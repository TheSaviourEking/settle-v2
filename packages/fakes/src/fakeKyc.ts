import { ok, rejected, unknown, type PersonName } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import type { KycProvider } from "@settle/ports";
import { storeFor, type FakeStore } from "./store.js";

export const FAKE_KYC_NS = "kyc";

type IdKind = "bvn" | "nin";
type DocStatus = "pending" | "approved" | "rejected" | "review";
type Doc = { status: DocStatus | "mystery_state"; name: PersonName | null };

export type FakeKyc = KycProvider & {
  /** Test hook: from now on `lookupId` returns this name for the number. */
  setIdentity(kind: IdKind, number: string, name: PersonName): Promise<void>;
  /** Test hook: undoes `setIdentity` (the store keeps every entry, so it is set to absent). */
  clearIdentity(kind: IdKind, number: string): Promise<void>;
  /** Test hook: what `documentResult(providerRef)` returns next, whether or not the document was submitted yet. */
  setDocumentResult(providerRef: string, status: DocStatus, name?: PersonName | null): Promise<void>;
  /** Test hook: the document check reports a status this system does not recognise (`documentResult` answers unknown). */
  setUnrecognisedDocumentStatus(providerRef: string): Promise<void>;
  /** Test hook: removes the document check, so it reads as never submitted (the store keeps a tombstone). */
  clearDocument(providerRef: string): Promise<void>;
};

const idKey = (kind: IdKind, number: string): string => `id:${kind}:${number}`;
const docKey = (providerRef: string): string => `doc:${providerRef}`;

/**
 * Identity lookups and document checks from the fake store (shared by the api and the worker). An unset
 * number is NOT_FOUND, a number ending 99 is `unknown`, and a submitted document stays `pending` until a test
 * decides it. Nothing returned by a lookup is stored beyond the test's own setIdentity.
 */
export function createFakeKyc(opts: { db?: Db; store?: FakeStore } = {}): FakeKyc {
  const store = opts.store ?? storeFor(opts.db);
  return {
    manifest: { provider: "fake", idKinds: ["bvn", "nin"], documents: true },
    async lookupId({ kind, number }) {
      if (number.endsWith("99")) return unknown("fake kyc: number ends 99");
      const name = await store.get<PersonName | false>(FAKE_KYC_NS, idKey(kind, number));
      return name ? ok({ name, dob: null }) : rejected("NOT_FOUND", "No such number");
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
    async setIdentity(kind, number, name) {
      await store.put(FAKE_KYC_NS, idKey(kind, number), name);
    },
    async clearIdentity(kind, number) {
      await store.put(FAKE_KYC_NS, idKey(kind, number), false);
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
