import { newId, ok, type Outcome } from "@settle/contracts";
import { lagosDayStart, namesMatch, tierFor } from "@settle/domain";
import type { CaseKind, CheckStatus, Clock, IdKind, KycProvider, Logger, Repos, ScreeningProvider, UnitOfWork } from "@settle/ports";
import { isId } from "../links/links.js";
import { refuse } from "../payouts/refusal.js";
import { ID_NAMES, ID_NAMES_JOINED } from "./country.js";
import { NOTIFY_COMPLIANCE, type CompliancePayload } from "./notices.js";
import { screenPerson } from "./screenPerson.js";

export type VerifyIdDeps = { uow: UnitOfWork; clock: Clock; kyc: KycProvider; screening: ScreeningProvider; log: Logger };
/** Applying a check needs no provider: ops runs it too (`kyc:decide approve`). */
export type ApplyTier2Deps = { uow: UnitOfWork; clock: Clock; log: Logger };

/** ID lookups (BVN and NIN, Tier 2 and recovery together) per user per Lagos day (D6). Document checks are counted apart. */
export const ID_LOOKUPS_PER_DAY = 3;

/** One lookup in flight per user: well above the adapter's 10 s deadline, so the daily row count is never raced. */
export const LOOKUP_GUARD_MS = 30_000;

/** An open case of these kinds means a person is already looking at the user's identity (pre-flight C9). */
const IN_REVIEW: ReadonlySet<CaseKind> = new Set(["person_screen", "document_review"]);

const ELEVEN_DIGITS = /^\d{11}$/;

const SAFE = "Your balance and limits are unchanged.";
const tierOff = () => refuse("TIER_OFF", `Verifying your ${ID_NAMES_JOINED} isn't available right now. ${SAFE}`);
const notFound = () => refuse("NOT_FOUND", "Not found");
const unavailable = () => refuse("VERIFICATION_UNAVAILABLE", `We couldn't check your number right now, and this try doesn't count. ${SAFE} Try again shortly.`);
const inReview = () => refuse("VERIFICATION_IN_REVIEW", `We're already checking your details and will email you when it's done. ${SAFE}`);
const rateLimited = () =>
  refuse("RATE_LIMITED", `You've used today's ${ID_LOOKUPS_PER_DAY} tries. You can try again after midnight, Lagos time. ${SAFE} Getting paid is never paused by a limit.`);
const lookupBusy = () => refuse("RATE_LIMITED", `We're still checking your last try. Wait half a minute and try again. ${SAFE}`);
const idNotFound = (kind: IdKind) => refuse("ID_NOT_FOUND", `We couldn't find that ${ID_NAMES[kind]}. Check the number and try again. ${SAFE}`);
const idMismatch = (kind: IdKind) =>
  refuse("ID_MISMATCH", `The name on that ${ID_NAMES[kind]} doesn't match the name on your bank account, so we couldn't verify it. ${SAFE}`);
const idInUse = (kind: IdKind) =>
  refuse("ID_IN_USE", `That ${ID_NAMES[kind]} is already verified on another Settle account. ${SAFE} If it's yours, email support@settleme.cash.`);

/** A tier at or above 2, as the result type holds it. */
const raised = (tier: number): 2 | 3 => (tier >= 3 ? 3 : 2);

/** A refusal raised inside the apply transaction, so everything it wrote rolls back. `mismatch`: record the check as a mismatch afterwards. */
class Refused extends Error {
  constructor(
    readonly outcome: Outcome<never>,
    readonly mismatch = false,
  ) {
    super("refused");
  }
}

type Check = { id: string; userId: string; kind: IdKind; number: string };

/** A decided Tier 2 check (one lookup spent), written on its own. The repo seals the number. */
async function recordCheck(r: Repos, c: Check, status: CheckStatus, at: Date): Promise<void> {
  const undecided = status === "screen_review";
  await r.compliance.insertCheck({ id: c.id, userId: c.userId, purpose: "tier2", kind: c.kind, number: c.number, providerRef: null, status, createdAt: at, decidedAt: undecided ? null : at });
}

/**
 * Verifies a BVN or NIN to raise a Tier 1 user to Tier 2 (D20, pre-flight C9, C21, C23):
 *  1. `tier2Enabled` (else TIER_OFF); a user already at Tier 2 or 3 gets `ok({ tier })` and nothing happens;
 *     the number must be 11 digits (VALIDATION).
 *  2. An open person-screen or document-review case answers VERIFICATION_IN_REVIEW, with no lookup.
 *  3. One lookup in flight per user (`LOOKUP_GUARD_MS`), then at most `ID_LOOKUPS_PER_DAY` lookups per Lagos day
 *     (both RATE_LIMITED): each answered lookup is one check row, so an `unknown` answer (or a throw), which
 *     writes nothing, spends nothing.
 *  4. The lookup: any refusal (NOT_FOUND or another code) is a counted `not_found` check and ID_NOT_FOUND;
 *     `unknown` or a throw is VERIFICATION_UNAVAILABLE.
 *  5. The ID's name must match one of the user's verified bank account names, else ID_MISMATCH.
 *  6. The person screen: not clear-or-flagged is VERIFICATION_UNAVAILABLE (uncounted: no final check status
 *     fits a matched name with no screen result); flagged holds the check for a person
 *     (`screen_review`, a `person_screen` case and a `verification_review` email) and answers `{ review: true }`.
 *  7. Clear: `applyTier2`'s transaction claims the number, stores it and raises the tier.
 * Provider calls run outside any transaction. Nothing personal is logged: only the check id and the outcome.
 */
export async function verifyTier2(deps: VerifyIdDeps, userId: string, i: { kind: IdKind; number: string }): Promise<Outcome<{ tier: 2 | 3 } | { review: true }>> {
  const now = deps.clock.now();
  const gate = await deps.uow.run(async (r): Promise<{ stop: Outcome<{ tier: 2 | 3 }> } | { accountNames: string[] }> => {
    if (!(await r.config.effective("feature_flags", now)).value.tier2Enabled) return { stop: tierOff() };
    const profile = await r.accounts.getCashoutProfile(userId);
    if (!profile) return { stop: notFound() };
    if (profile.tier >= 2) return { stop: ok({ tier: raised(profile.tier) }) };
    if ((i.kind !== "bvn" && i.kind !== "nin") || typeof i.number !== "string" || !ELEVEN_DIGITS.test(i.number)) {
      return { stop: refuse("VALIDATION", `A ${ID_NAMES_JOINED} is 11 digits. Check it and try again. ${SAFE}`) };
    }
    if ((await r.compliance.openCasesOf(userId)).some((c) => IN_REVIEW.has(c.kind))) return { stop: inReview() };
    // Serialises lookups per user (consumeRate holds the bucket's lock), so parallel tries cannot all pass the count below.
    if (!(await r.identity.consumeRate([{ bucket: `kyc:lookup:${userId}`, limit: 1, windowMs: LOOKUP_GUARD_MS }], now))) return { stop: lookupBusy() };
    if ((await r.compliance.countChecksSince(userId, ["bvn", "nin"], lagosDayStart(now))) >= ID_LOOKUPS_PER_DAY) return { stop: rateLimited() };
    return { accountNames: (await r.accounts.listBankAccountsPublic(userId)).map((a) => a.accountName) };
  });
  if ("stop" in gate) return gate.stop;

  const check: Check = { id: newId(), userId, kind: i.kind, number: i.number };
  const record = async (status: CheckStatus): Promise<void> => {
    await deps.uow.run((r) => recordCheck(r, check, status, deps.clock.now()));
    deps.log.info("kyc.tier2", { checkId: check.id, outcome: status });
  };

  let found: Awaited<ReturnType<KycProvider["lookupId"]>>;
  try {
    found = await deps.kyc.lookupId({ kind: i.kind, number: i.number });
  } catch {
    // The error is never logged: an adapter's message may carry the number.
    deps.log.warn("kyc.tier2", { outcome: "lookup_unavailable", result: "throw" });
    return unavailable();
  }
  if (found.kind === "unknown") {
    deps.log.warn("kyc.tier2", { outcome: "lookup_unavailable", result: "unknown" });
    return unavailable();
  }
  // Any definite refusal was an answered (paid) lookup: it counts, so it cannot be repeated without limit.
  if (found.kind === "rejected") {
    await record("not_found");
    return idNotFound(i.kind);
  }

  // Any verified account may match (D3): names differ between banks only in order and extras, which the rule allows.
  if (!gate.accountNames.some((n) => namesMatch(found.value.name, n) === "match")) {
    await record("mismatch");
    return idMismatch(i.kind);
  }

  const screen = await screenPerson(deps.screening, found.value);
  if (screen === "unavailable") {
    deps.log.warn("kyc.tier2", { outcome: "screen_unavailable" });
    return unavailable();
  }
  if (screen === "review") {
    const caseId = newId();
    await deps.uow.run(async (r) => {
      const at = deps.clock.now();
      // The number is kept (sealed) on the check, so ops can approve it later with `applyTier2`.
      await recordCheck(r, check, "screen_review", at);
      await r.compliance.openCase({ id: caseId, userId, kind: "person_screen", subjectId: check.id, openedAt: at });
      const payload: CompliancePayload = { template: "verification_review", userId, checkId: check.id };
      await r.outbox.enqueue({ topic: NOTIFY_COMPLIANCE, key: `verification_review:${check.id}`, payload, availableAt: at });
    });
    deps.log.info("kyc.tier2", { checkId: check.id, caseId, outcome: "screen_review" });
    return ok({ review: true as const });
  }
  return apply(deps, check, true);
}

/**
 * Applies a cleared Tier 2 check in one transaction, holding the user's row lock so concurrent verifications
 * run one at a time: claim the number for this user (one ID, one account), store it, mark the check `matched`,
 * raise the tier with `tierFor` (never lowering it) and, if it rose, queue `identity_verified`.
 *  - `taken` is ID_IN_USE; a different number of the same kind already held is ID_MISMATCH. Both roll back
 *    and leave the check a `mismatch`.
 *  - `fresh`: the check is new (the clear path of `verifyTier2`) and inserted here; otherwise it is a stored
 *    `screen_review` check, and one already `matched` was applied before: the answer is the same, nothing is written.
 */
async function apply(deps: ApplyTier2Deps, c: Check, fresh: boolean): Promise<Outcome<{ tier: 2 | 3 }>> {
  try {
    return await deps.uow.run(async (r) => {
      const now = deps.clock.now();
      const profile = await r.accounts.lockCashoutProfile(c.userId);
      if (!profile) throw new Refused(notFound());
      if (!fresh) {
        const stored = await r.compliance.checkById(c.id);
        if (stored?.status === "matched") {
          // Applied before. Answer the tier as it is now; a user since put back below Tier 2 is for ops, not a retry.
          if (profile.tier < 2) throw new Refused(refuse("CONFLICT", "That check was applied, but the account is no longer above Tier 1."));
          return ok({ tier: raised(profile.tier) });
        }
        if (stored?.status !== "screen_review") throw new Refused(refuse("CONFLICT", "That check was already decided."));
      }
      const claim = await r.compliance.claimVerifiedId(c.kind, c.number, c.userId, now);
      if (claim === "taken") throw new Refused(idInUse(c.kind), true);
      // The user already holds a different verified number of this kind.
      if (claim === "already_set") throw new Refused(idMismatch(c.kind), true);
      if ((await r.compliance.setIdNumber(c.userId, c.kind, c.number, now)) === "already_set") throw new Refused(idMismatch(c.kind), true);
      if (fresh) await recordCheck(r, c, "matched", now);
      else if (!(await r.compliance.decideCheck(c.id, "matched", now))) throw new Refused(refuse("CONFLICT", "That check was already decided."));

      // Tier 3 is only open to Tier 2 users (its document route refuses below Tier 2), so a user raised from
      // Tier 1 here has no approved document yet: `tierFor` gives 2.
      const { hasAddress } = await r.compliance.kycStatus(c.userId);
      const tier = tierFor({ tier2Check: true, documentApproved: false, hasAddress });
      if (tier > profile.tier) {
        await r.accounts.setTier(c.userId, tier);
        const payload: CompliancePayload = { template: "identity_verified", userId: c.userId, checkId: c.id, kind: c.kind, tier: raised(tier), verifiedAt: now.toISOString() };
        await r.outbox.enqueue({ topic: NOTIFY_COMPLIANCE, key: `identity_verified:${c.id}`, payload, availableAt: now });
      }
      deps.log.info("kyc.tier2", { checkId: c.id, outcome: "matched" });
      return ok({ tier: raised(Math.max(tier, profile.tier)) });
    });
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    if (e.mismatch) {
      await deps.uow.run(async (r) => {
        const at = deps.clock.now();
        if (fresh) await recordCheck(r, c, "mismatch", at);
        else await r.compliance.decideCheck(c.id, "mismatch", at);
      });
      deps.log.info("kyc.tier2", { checkId: c.id, outcome: "mismatch" });
    }
    return e.outcome;
  }
}

/**
 * The Tier 2 apply step on its own, for a `screen_review` check a person cleared (ops `kyc:decide approve`,
 * pre-flight C9): the same transaction as the clear path of `verifyTier2`, reading the number from the check.
 * Idempotent: a check already applied answers `ok` again and writes nothing. An unknown check, or one that is
 * not a Tier 2 ID check, is NOT_FOUND; one decided otherwise (a mismatch, say) is CONFLICT.
 */
export async function applyTier2(deps: ApplyTier2Deps, checkId: string): Promise<Outcome<{ tier: 2 | 3 }>> {
  if (!isId(checkId)) return notFound();
  const c = await deps.uow.run((r) => r.compliance.checkById(checkId));
  if (!c || c.purpose !== "tier2" || c.userId === null || c.number === null || (c.kind !== "bvn" && c.kind !== "nin")) return notFound();
  return apply(deps, { id: c.id, userId: c.userId, kind: c.kind, number: c.number }, false);
}
