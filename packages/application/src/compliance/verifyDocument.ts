import { newId, ok, type Outcome } from "@settle/contracts";
import { lagosDayStart, missingTier2Ids } from "@settle/domain";
import type { Clock, DeclaredAddress, KycProvider, Logger, UnitOfWork } from "@settle/ports";
import { refuse } from "../payouts/refusal.js";
import { DOCUMENT_NAME, idNamesOf, tier2IdsPhrase } from "./country.js";
import { IN_REVIEW_CASES } from "./verifyId.js";

export type SubmitTier3Deps = { uow: UnitOfWork; clock: Clock; kyc: KycProvider; log: Logger };

/** Document submissions per user per Lagos day (D6). ID lookups are counted apart. */
export const DOCUMENTS_PER_DAY = 3;
/** The most one image may weigh (D16). */
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
/** One submission in flight per user, well above the adapter's 10 s deadline, so the daily count is never raced. */
export const DOCUMENT_GUARD_MS = 30_000;

const JPEG = [0xff, 0xd8, 0xff];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const startsWith = (b: Uint8Array, magic: number[]): boolean => b.length > magic.length && magic.every((m, i) => b[i] === m);

/** A JPEG or PNG (by its magic bytes, never its name or declared type) of at most 5 MB (D16). */
export function isUploadImage(b: unknown): b is Uint8Array {
  return b instanceof Uint8Array && b.byteLength <= MAX_UPLOAD_BYTES && (startsWith(b, JPEG) || startsWith(b, PNG));
}

const field = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s.length > 0 && s.length <= max && !/\p{Cc}/u.test(s) ? s : null;
};

/** A declared Nigerian address (D7), trimmed, with only its known fields; null if it is not one. */
export function parseAddress(a: unknown): DeclaredAddress | null {
  if (typeof a !== "object" || a === null) return null;
  const v = a as Record<string, unknown>;
  const line1 = field(v["line1"], 200);
  const city = field(v["city"], 100);
  const state = field(v["state"], 100);
  if (!line1 || !city || !state || v["country"] !== "NG") return null;
  if (v["line2"] !== undefined && v["line2"] !== null && typeof v["line2"] !== "string") return null;
  const raw2 = typeof v["line2"] === "string" ? v["line2"].trim() : "";
  if (raw2 && !field(raw2, 200)) return null;
  return { line1, ...(raw2 ? { line2: raw2 } : {}), city, state, country: "NG" };
}

const SAFE = "Your balance and limits are unchanged.";
const tierOff = () => refuse("TIER_OFF", `Verifying an ${DOCUMENT_NAME} isn't available right now. ${SAFE}`);
const tierRequired = (requiresBvn: boolean) => refuse("TIER_REQUIRED", `Verify your ${tier2IdsPhrase(requiresBvn)} first, then add an ${DOCUMENT_NAME}. ${SAFE}`);
/** A Tier 2 user still missing a Tier 2 ID the flag asks for: Tier 3 waits for it (R3). */
const idsMissing = (missing: Array<"nin" | "bvn">) =>
  refuse("TIER_REQUIRED", `Add your ${idNamesOf(missing)} first, then your ${DOCUMENT_NAME}. ${SAFE}`, { missingIds: missing.join(",") });
const uploadInvalid = () => refuse("UPLOAD_INVALID", `Each photo must be a JPEG or PNG of at most 5 MB. Take them again and try once more. ${SAFE}`);
const unreadable = () => refuse("UPLOAD_INVALID", `We couldn't use those photos. Take them again in good light, with the whole ${DOCUMENT_NAME} in view. ${SAFE}`);
const badAddress = () => refuse("VALIDATION", `Add your street address, city and state in Nigeria. ${SAFE}`);
const inReview = () => refuse("VERIFICATION_IN_REVIEW", `We're already checking your details, and the result will show in Settle. ${SAFE}`);
const busy = () => refuse("RATE_LIMITED", `Wait half a minute and try again. ${SAFE}`);
const rateLimited = () =>
  refuse("RATE_LIMITED", `You've sent ${DOCUMENTS_PER_DAY} documents today. You can try again after midnight, Lagos time. ${SAFE} Getting paid is never paused by a limit.`);
const unavailable = () => refuse("VERIFICATION_UNAVAILABLE", `We couldn't send your photos right now, and this try doesn't count. ${SAFE} Try again shortly.`);

/**
 * Starts a Tier 3 check (D7, D16, pre-flight C9, C15): an ID document and a selfie, plus a declared address.
 *  1. `tier3Enabled` (TIER_OFF); Tier 2 first (TIER_REQUIRED); a Tier 3 user has nothing to add (CONFLICT); every
 *     Tier 2 ID the flag asks for first (TIER_REQUIRED with `detail.missingIds`, R3).
 *  2. The address must be a Nigerian street address (VALIDATION); each image a JPEG or PNG of at most 5 MB, by
 *     its magic bytes (UPLOAD_INVALID).
 *  3. An open `IN_REVIEW_CASES` case, or a tier check still `pending` (`pendingCheckOf`), is
 *     VERIFICATION_IN_REVIEW; then one submission in flight per user and `DOCUMENTS_PER_DAY` per Lagos day
 *     (RATE_LIMITED).
 *  4. The check id is generated first and sent as `ref`. `unknown` (or a throw) is VERIFICATION_UNAVAILABLE and
 *     stores nothing; a refusal is a counted `rejected` check and UPLOAD_INVALID.
 *  5. Then, in one transaction, the address (the repo seals it) and the `pending` check with its provider ref.
 * The images go to the provider and nowhere else: never a column, a log line or an outbox payload.
 */
export async function submitTier3(
  deps: SubmitTier3Deps,
  userId: string,
  i: { address: DeclaredAddress; front: Uint8Array; back?: Uint8Array; selfie: Uint8Array },
): Promise<Outcome<{ checkId: string }>> {
  const now = deps.clock.now();
  const gate = await deps.uow.run(async (r): Promise<Outcome<never> | { address: DeclaredAddress }> => {
    const flags = (await r.config.effective("feature_flags", now)).value;
    if (!flags.tier3Enabled) return tierOff();
    const profile = await r.accounts.getCashoutProfile(userId);
    if (!profile) return refuse("NOT_FOUND", "Not found");
    if (profile.tier < 2) return tierRequired(flags.tier2RequiresBvn);
    if (profile.tier >= 3) return refuse("CONFLICT", `Your account is already at Tier 3. ${SAFE}`);
    const missing = missingTier2Ids(await r.compliance.kycStatus(userId), flags.tier2RequiresBvn);
    if (missing.length > 0) return idsMissing(missing);
    const address = parseAddress(i.address);
    if (!address) return badAddress();
    if (!isUploadImage(i.front) || !isUploadImage(i.selfie) || (i.back !== undefined && !isUploadImage(i.back))) return uploadInvalid();
    if ((await r.compliance.openCasesOf(userId)).some((c) => IN_REVIEW_CASES.has(c.kind))) return inReview();
    // One tier check at a time: a document still with the provider is answered by the poll, not by another.
    if (await r.compliance.pendingCheckOf(userId)) return inReview();
    // Serialises submissions per user (consumeRate holds the bucket's lock), so parallel tries cannot all pass the count.
    if (!(await r.identity.consumeRate([{ bucket: `kyc:document:${userId}`, limit: 1, windowMs: DOCUMENT_GUARD_MS }], now))) return busy();
    if ((await r.compliance.countChecksSince(userId, "tier3", ["document"], lagosDayStart(now))) >= DOCUMENTS_PER_DAY) return rateLimited();
    return { address };
  });
  if ("kind" in gate) return gate;

  const checkId = newId();
  let sent: Awaited<ReturnType<KycProvider["submitDocument"]>>;
  try {
    sent = await deps.kyc.submitDocument({ ref: checkId, front: i.front, ...(i.back !== undefined ? { back: i.back } : {}), selfie: i.selfie });
  } catch {
    // The error is never logged: an adapter's message could carry what it was sent.
    deps.log.warn("kyc.tier3", { checkId, outcome: "submit_unavailable", result: "throw" });
    return unavailable();
  }
  if (sent.kind === "unknown") {
    deps.log.warn("kyc.tier3", { checkId, outcome: "submit_unavailable", result: "unknown" });
    return unavailable();
  }
  const at = deps.clock.now();
  if (sent.kind === "rejected") {
    // An answered submission: it counts, so it cannot be repeated without limit.
    await deps.uow.run((r) =>
      r.compliance.insertCheck({ id: checkId, userId, purpose: "tier3", kind: "document", number: null, providerRef: null, status: "rejected", createdAt: at, decidedAt: at, pairCheckId: null, confirmVerdict: null }),
    );
    deps.log.info("kyc.tier3", { checkId, outcome: "rejected" });
    return unreadable();
  }
  await deps.uow.run(async (r) => {
    await r.compliance.setAddress(userId, gate.address, at);
    await r.compliance.insertCheck({ id: checkId, userId, purpose: "tier3", kind: "document", number: null, providerRef: sent.value.providerRef, status: "pending", createdAt: at, decidedAt: null, pairCheckId: null, confirmVerdict: null });
  });
  deps.log.info("kyc.tier3", { checkId, outcome: "pending" });
  return ok({ checkId });
}
