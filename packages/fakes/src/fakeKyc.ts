import { ok, rejected, unknown, type IdConfirmation, type PersonName } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import type { KycProvider } from "@settle/ports";
import { storeFor, type FakeStore } from "./store.js";

export const FAKE_KYC_NS = "kyc";

type IdKind = "bvn" | "nin";
type DocStatus = "pending" | "approved" | "rejected" | "review";
type Doc = { status: DocStatus | "mystery_state"; name: PersonName | null };
type Identity = { name: PersonName; dob: string | null };

/**
 * Every fake identity is born on this day unless a test says otherwise. So a BVN set for "another person" with the
 * default date of birth confirms as `partial`, not `no_match`: give it a different dob too.
 */
export const FAKE_DOB = "1990-01-01";

export type FakeKyc = KycProvider & {
  /** Test hook: from now on `lookupId` returns this name and date of birth for the number, and `confirmId` checks against them. */
  setIdentity(kind: IdKind, number: string, name: PersonName, dob?: string | null): Promise<void>;
  /** Test hook: undoes `setIdentity` (the store keeps every entry, so it is set to absent). */
  clearIdentity(kind: IdKind, number: string): Promise<void>;
  /** Test hook: `confirmId` for this BVN answers exactly this, whatever it is sent. */
  setConfirmation(number: string, c: IdConfirmation): Promise<void>;
  /**
   * Test hook: `confirmId` for this BVN answers `rejected` with this code (say, a refusal of our own request rather
   * than a NOT_FOUND), whatever it is sent. Replaces a `setConfirmation`, and `clearConfirmation` undoes it.
   */
  setConfirmRefusal(number: string, code: string): Promise<void>;
  /** Test hook: undoes `setConfirmation` and `setConfirmRefusal`. */
  clearConfirmation(number: string): Promise<void>;
  /** Test hook: what `documentResult(providerRef)` returns next, whether or not the document was submitted yet. */
  setDocumentResult(providerRef: string, status: DocStatus, name?: PersonName | null): Promise<void>;
  /** Test hook: the document check reports a status this system does not recognise (`documentResult` answers unknown). */
  setUnrecognisedDocumentStatus(providerRef: string): Promise<void>;
  /** Test hook: removes the document check, so it reads as never submitted (the store keeps a tombstone). */
  clearDocument(providerRef: string): Promise<void>;
};

const idKey = (kind: IdKind, number: string): string => `id:${kind}:${number}`;
const confirmKey = (number: string): string => `confirm:bvn:${number}`;
const docKey = (providerRef: string): string => `doc:${providerRef}`;
const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
const field = (match: boolean) => ({ match, confidence: match ? 100 : 0 });

/**
 * Identity lookups, BVN confirmations and document checks from the fake store (shared by the api and the worker).
 *  - An unset number is NOT_FOUND, and a number ending 99 is `unknown`, for a lookup and a confirmation alike.
 *  - `confirmId` compares the sent name and date of birth with the set BVN identity: each name field matches on
 *    case-insensitive trimmed equality (confidence 100, else 0), and the date of birth on equality (no confidence;
 *    null if either side has none). `setConfirmation` overrides the answer, and `setConfirmRefusal` makes it a
 *    refusal with any code.
 *  - A submitted document stays `pending` until a test decides it.
 * `idKinds`, `confirmKinds` and `documentNames` shape the manifest, so a test can stand in for a vendor that cannot
 * answer a kind, or one whose document check reads no name (no recovery by photo).
 * Nothing returned is stored beyond the test's own hooks.
 */
export function createFakeKyc(opts: { db?: Db; store?: FakeStore; idKinds?: Array<IdKind>; confirmKinds?: Array<"bvn">; documentNames?: boolean } = {}): FakeKyc {
  const store = opts.store ?? storeFor(opts.db);
  return {
    manifest: { provider: "fake", idKinds: opts.idKinds ?? ["bvn", "nin"], confirmKinds: opts.confirmKinds ?? ["bvn"], documents: true, documentNames: opts.documentNames ?? true },
    async lookupId({ kind, number }) {
      if (number.endsWith("99")) return unknown("fake kyc: number ends 99");
      const found = await store.get<Identity | false>(FAKE_KYC_NS, idKey(kind, number));
      return found ? ok({ name: found.name, dob: found.dob }) : rejected("NOT_FOUND", "No such number");
    },
    async confirmId({ number, name, dob }) {
      if (number.endsWith("99")) return unknown("fake kyc: number ends 99");
      const set = await store.get<IdConfirmation | { refused: string } | false>(FAKE_KYC_NS, confirmKey(number));
      if (set && "refused" in set) return rejected(set.refused, "fake kyc: refused");
      if (set) return ok(set);
      const found = await store.get<Identity | false>(FAKE_KYC_NS, idKey("bvn", number));
      if (!found) return rejected("NOT_FOUND", "No such number");
      return ok({
        firstName: field(same(found.name.first, name.first)),
        lastName: field(same(found.name.last, name.last)),
        dob: found.dob === null || dob === null ? null : { match: found.dob === dob, confidence: null },
      });
    },
    async submitDocument({ ref }) {
      const providerRef = `doc_${ref}`;
      const pending: Doc = { status: "pending", name: null };
      const kept = await store.putIfAbsent<Doc | false>(FAKE_KYC_NS, docKey(providerRef), pending);
      if (!kept) await store.put(FAKE_KYC_NS, docKey(providerRef), pending); // a cleared check starts again
      return ok({ providerRef });
    },
    async documentResult(providerRef) {
      const doc = await store.get<Doc | false>(FAKE_KYC_NS, docKey(providerRef));
      if (!doc) return rejected("NOT_FOUND", "No such document check");
      if (doc.status === "mystery_state") return unknown("fake kyc: unrecognised document status");
      return ok({ status: doc.status, name: doc.name });
    },
    async setIdentity(kind, number, name, dob = FAKE_DOB) {
      await store.put(FAKE_KYC_NS, idKey(kind, number), { name, dob } satisfies Identity);
    },
    async clearIdentity(kind, number) {
      await store.put(FAKE_KYC_NS, idKey(kind, number), false);
    },
    async setConfirmation(number, c) {
      await store.put(FAKE_KYC_NS, confirmKey(number), c);
    },
    async setConfirmRefusal(number, code) {
      await store.put(FAKE_KYC_NS, confirmKey(number), { refused: code });
    },
    async clearConfirmation(number) {
      await store.put(FAKE_KYC_NS, confirmKey(number), false);
    },
    async setDocumentResult(providerRef, status, name = null) {
      await store.put(FAKE_KYC_NS, docKey(providerRef), { status, name } satisfies Doc);
    },
    async setUnrecognisedDocumentStatus(providerRef) {
      await store.put(FAKE_KYC_NS, docKey(providerRef), { status: "mystery_state", name: null } satisfies Doc);
    },
    async clearDocument(providerRef) {
      await store.put(FAKE_KYC_NS, docKey(providerRef), false);
    },
  };
}
