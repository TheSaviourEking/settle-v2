import { ok, rejected, unknown, type FieldMatch, type IdConfirmation, type Outcome, type PersonName } from "@settle/contracts";
import type { KycProvider } from "@settle/ports";
import { normaliseDob } from "./dates.js";
import { objectOf, type CallResult, type Http } from "./http.js";

/** Our own text: the vendor's never crosses the port (`unwrap` may show a rejection's message to a client). */
const NO_RECORD = "No record for that number";

/** Lookup kinds the vendor still sells over the API: full BVN lookup is closed to new API customers. */
const ID_KINDS: Array<"nin"> = ["nin"];

const failed = (what: string, r: Extract<CallResult, { kind: "failed" }>) => unknown<never>(`${what}: ${r.reason}`);

/**
 * A name field: trimmed with inner whitespace collapsed, casing kept. `undefined` when absent, null or blank; null
 * when not text.
 */
function text(v: unknown): string | null | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") return null;
  return v.trim().replace(/\s+/g, " ") || undefined;
}

/** Two spellings name the same value when they differ only in case or Unicode form (`JOHN` and `John`). */
const sameName = (x: string, y: string): boolean => x.normalize("NFC").toLowerCase() === y.normalize("NFC").toLowerCase();

/**
 * The one value of a field the vendor spells two ways (`first_name` or `firstname`), in the first spelling's casing.
 * `undefined` when neither is present, `false` when one is not text or the two differ beyond case and Unicode form:
 * an unrecognised record.
 */
function spelled(entity: Record<string, unknown>, a: string, b: string): string | undefined | false {
  const x = text(entity[a]);
  const y = text(entity[b]);
  if (x === null || y === null) return false;
  if (x !== undefined && y !== undefined && !sameName(x, y)) return false;
  return x ?? y;
}

/**
 * The person on a lookup record, or null when the record is not one we recognise: a first or last name missing or
 * empty, or two spellings of a field that disagree. Photos, phone numbers and every other field are ignored.
 */
function personOf(entity: Record<string, unknown>): { name: PersonName; dob: string | null } | null {
  const first = spelled(entity, "first_name", "firstname");
  const middle = spelled(entity, "middle_name", "middlename");
  const last = spelled(entity, "last_name", "surname");
  if (first === false || middle === false || last === false || !first || !last) return null;
  const dob = normaliseDob(entity["date_of_birth"] ?? entity["birthdate"] ?? entity["dateOfBirth"]);
  return { name: { first, middle: middle ?? null, last }, dob };
}

/** A lookup's explicit "no record" (the vendor's docs: 404, or 400 saying "not found"). A wrong path is never one. */
function noRecord(status: number, json: unknown): boolean {
  const error = objectOf(json)?.["error"];
  if (typeof error !== "string" || /page not found/i.test(error)) return false;
  return status === 404 || (status === 400 && /\bnot found\b/i.test(error));
}

/** Statuses of a Validate BVN answer that say nothing about the number: our account, our rate, or the source. */
const CONFIRM_SAYS_NOTHING: ReadonlySet<number> = new Set([401, 402, 403, 408, 424, 429]);

/** One field of a Validate BVN answer, or null when it is not `{ status: boolean, confidence_value?: 0..100 }`. */
function fieldMatch(v: unknown): FieldMatch | null {
  const o = objectOf(v);
  if (!o || typeof o["status"] !== "boolean") return null;
  const c = o["confidence_value"];
  if (c === undefined || c === null) return { match: o["status"], confidence: null };
  if (typeof c !== "number" || !Number.isFinite(c) || c < 0 || c > 100) return null;
  return { match: o["status"], confidence: c };
}

/**
 * A Validate BVN 200, or null when it is not a shape we recognise. The date-of-birth object's key is not
 * documented: it is read as `dob` (the request's name), else `date_of_birth`. A `bvn` object whose status is not
 * true is unrecognised: the docs never say what it means.
 */
function confirmationOf(json: unknown, sentDob: boolean): IdConfirmation | null {
  const entity = objectOf(objectOf(json)?.["entity"]);
  if (!entity) return null;
  const bvn = entity["bvn"];
  if (bvn !== undefined && objectOf(bvn)?.["status"] !== true) return null;
  const firstName = fieldMatch(entity["first_name"]);
  const lastName = fieldMatch(entity["last_name"]);
  if (!firstName || !lastName) return null;
  const rawDob = entity["dob"] ?? entity["date_of_birth"];
  if (rawDob === undefined || rawDob === null) return { firstName, lastName, dob: null };
  const dob = fieldMatch(rawDob);
  if (!dob) return null;
  return { firstName, lastName, dob: sentDob ? dob : null };
}

// ---- documents --------------------------------------------------------------------------------------------------

type DocStatus = "approved" | "rejected" | "review";
const DOC_STATUSES: ReadonlySet<string> = new Set<DocStatus>(["approved", "rejected", "review"]);
/** The vendor's own cutoff is ambiguous (60 or 90): below this a matching face still goes to a person. */
export const FACE_MIN_CONFIDENCE = 90;
/**
 * The vendor's lower reading of a "successful match": only a different face scored below it, on clean images, is
 * rejected. Between this and its `match` cutoff a person looks, so the ambiguity never blames the user.
 */
export const FACE_REJECT_BELOW = 60;
const QUALITY_FLAGS = ["photoId_glare", "photoId_image_blurry", "selfie_glare", "selfie_image_blurry", "sunglasses"] as const;

const isJpeg = (b: Uint8Array): boolean => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const isPng = (b: Uint8Array): boolean => b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((x, i) => b[i] === x);
/** Base64 with no data-URI prefix, as the docs ask. */
const b64 = (b: Uint8Array): string => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("base64");

/** Whether the analysis read a name we could trust: status-1 items only (2 is "present but unreadable"). */
function nameRead(textData: unknown): boolean {
  if (!Array.isArray(textData)) return false;
  const read = new Map<string, string>();
  for (const item of textData) {
    const o = objectOf(item);
    const key = o?.["field_key"];
    const value = text(o?.["value"]);
    if (o?.["status"] === 1 && typeof key === "string" && value) read.set(key, value);
  }
  return read.has("last_name") && (read.has("first_name") || read.has("given_names"));
}

/**
 * The document verdict from the two synchronous answers, or null when either is not a shape we recognise. Ordered:
 * a different face scored below `FACE_REJECT_BELOW` with all five image flags present and false is `rejected`; any
 * other different face (a flag set or missing, or a score the vendor's cutoff leaves ambiguous), a face match below
 * `FACE_MIN_CONFIDENCE`, a document the analysis calls invalid (its only published example is a missing expiry
 * date) or no trusted name read is `review`; only a valid document, a sure face match and a readable name is
 * `approved`.
 */
function verdictOf(analysis: unknown, photo: unknown): DocStatus | null {
  const a = objectOf(objectOf(analysis)?.["entity"]);
  const selfie = objectOf(objectOf(objectOf(photo)?.["entity"])?.["selfie"]);
  const overall = objectOf(a?.["status"])?.["overall_status"];
  const match = selfie?.["match"];
  const confidence = selfie?.["confidence_value"];
  if (!a || !selfie || (overall !== 0 && overall !== 1) || typeof match !== "boolean" || typeof confidence !== "number" || !Number.isFinite(confidence)) return null;
  if (!match) return confidence < FACE_REJECT_BELOW && QUALITY_FLAGS.every((f) => selfie[f] === false) ? "rejected" : "review";
  if (confidence < FACE_MIN_CONFIDENCE || overall === 0 || !nameRead(a["text_data"])) return "review";
  return "approved";
}

const REF_PREFIX = "doc_";
/**
 * The vendor's document API is synchronous and keeps nothing, while the port polls `documentResult` from another
 * process. So the verdict travels in the reference itself: `doc_{ref}:{status}`. It carries our check id and the
 * verdict only, never a name or anything the vendor said about the person (names are never stored).
 *
 * The verdict is unauthenticated text, trusted only because `documentResult` always answers `name: null`, so the
 * poll holds even an "approved" ref for a person. **If `name` ever becomes non-null, the ref's verdict must be
 * authenticated first** (bound to its check id, for example an HMAC over `checkId:status`, or kept in a sealed
 * column): otherwise any string ending `:approved` would approve a document unseen. `statusOfRef` does not check that
 * the id in the ref is the row's id.
 */
const docRef = (ref: string, status: DocStatus): string => `${REF_PREFIX}${ref}:${status}`;
function statusOfRef(providerRef: string): DocStatus | null {
  const at = providerRef.lastIndexOf(":");
  if (!providerRef.startsWith(REF_PREFIX) || at <= REF_PREFIX.length) return null;
  const status = providerRef.slice(at + 1);
  return DOC_STATUSES.has(status) ? (status as DocStatus) : null;
}

/**
 * The identity provider behind `KycProvider`:
 *  - `lookupId("nin")`: NIN Lookup (Basic). Only an explicit "no record" is `rejected("NOT_FOUND")`; timeouts, 3xx,
 *    other 4xx, 5xx and unrecognised records are `unknown`. `lookupId("bvn")` makes no call: full BVN lookup is not
 *    sold to new API customers, so a BVN is only ever confirmed (`confirmId`).
 *  - `confirmId("bvn")`: Validate BVN. Every answered 4xx with a JSON body, except 401, 402, 403, 408, 424 and 429,
 *    is `rejected("NOT_FOUND")`, whatever the JSON says, so every answered guess is a counted try (D6). Those six,
 *    a 4xx without a JSON body, 5xx, 3xx, timeouts and any 200 we do not recognise are `unknown`.
 *  - `submitDocument`: document analysis and the selfie-to-ID face match, at once; the verdict travels in the
 *    `providerRef` (see `docRef`), and `documentResult` reads it back with no name.
 */
export function createDojahKyc(http: Http): KycProvider {
  return {
    // documentNames: the vendor's document API gives no reliable name field (staging check S11b), so
    // `documentResult` always answers `name: null` and the D11 name match cannot run: no recovery by photo.
    manifest: { provider: "dojah", idKinds: ID_KINDS, confirmKinds: ["bvn"], documents: true, documentNames: false },

    async lookupId({ kind, number }) {
      if (kind !== "nin") return unknown("bvn lookup is not offered: a bvn is confirmed, never looked up");
      const r = await http.call({ op: "nin", method: "GET", path: "/api/v1/kyc/nin", query: { nin: number } });
      if (r.kind === "failed") return failed("nin lookup", r);
      if (r.status === 200) {
        const entity = objectOf(objectOf(r.json)?.["entity"]);
        const person = entity ? personOf(entity) : null;
        if (person) return ok(person);
        http.unrecognised("nin", r.status, r.json);
        return unknown("nin lookup: unrecognised record");
      }
      if (noRecord(r.status, r.json)) return rejected("NOT_FOUND", NO_RECORD);
      return unknown(`nin lookup: status ${r.status}`);
    },

    async confirmId({ number, name, dob }) {
      const query: Record<string, string> = { bvn: number, first_name: name.first, last_name: name.last };
      if (dob !== null) query["dob"] = dob;
      const r = await http.call({ op: "bvn_validate", method: "GET", path: "/api/v1/kyc/bvn", query });
      if (r.kind === "failed") return failed("bvn confirmation", r);
      if (r.status === 200) {
        const c = confirmationOf(r.json, dob !== null);
        if (c) return ok(c);
        http.unrecognised("bvn_validate", r.status, r.json);
        return unknown("bvn confirmation: unrecognised answer");
      }
      if (r.status >= 400 && r.status < 500 && !CONFIRM_SAYS_NOTHING.has(r.status) && r.json !== undefined) return rejected("NOT_FOUND", NO_RECORD);
      return unknown(`bvn confirmation: status ${r.status}`);
    },

    async submitDocument({ ref, front, back, selfie }): Promise<Outcome<{ providerRef: string }>> {
      // The upload route already allows only JPEG or PNG; anything else never leaves this process.
      if (![front, selfie, ...(back ? [back] : [])].every((b) => isJpeg(b) || isPng(b))) return unknown("document: not a jpeg or png");
      const [analysis, photo] = await Promise.all([
        http.call({
          op: "document_analysis",
          method: "POST",
          path: "/api/v1/document/analysis",
          body: { input_type: "base64", imagefrontside: b64(front), ...(back ? { imagebackside: b64(back) } : {}) },
        }),
        http.call({ op: "photo_id", method: "POST", path: "/api/v1/kyc/photoid/verify", body: { photoid_image: b64(front), selfie_image: b64(selfie) } }),
      ]);
      // A 400 (a bad image cannot be told from our own bug), a 424 and every other non-200 are no answer.
      if (analysis.kind === "failed") return failed("document analysis", analysis);
      if (photo.kind === "failed") return failed("document face match", photo);
      if (analysis.status !== 200 || photo.status !== 200) return unknown(`document: status ${analysis.status}/${photo.status}`);
      const status = verdictOf(analysis.json, photo.json);
      if (!status) {
        http.unrecognised("document_analysis", analysis.status, analysis.json);
        http.unrecognised("photo_id", photo.status, photo.json);
        return unknown("document: unrecognised answer");
      }
      return ok({ providerRef: docRef(ref, status) });
    },

    async documentResult(providerRef) {
      const status = statusOfRef(providerRef);
      // A reference this adapter never minted is no answer: a broken or foreign ref shows as a stale poll loop.
      if (!status) return unknown("document: not a reference this adapter minted");
      return ok({ status, name: null });
    },
  };
}
