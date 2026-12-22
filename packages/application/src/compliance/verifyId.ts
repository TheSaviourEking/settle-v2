import { newId, ok, type Outcome } from "@settle/contracts";
import { confirmVerdict, lagosDayStart, missingTier2Ids, namesMatch, tierFor } from "@settle/domain";
import type { CaseKind, CheckStatus, Clock, IdentityCheck, IdKind, KycProvider, Logger, Repos, ScreeningProvider, UnitOfWork } from "@settle/ports";
import { isId } from "../links/links.js";
import { refuse } from "../payouts/refusal.js";
import { ID_NAMES, tier2IdsPhrase } from "./country.js";
import { NOTIFY_COMPLIANCE, type CompliancePayload } from "./notices.js";
import { screenPerson } from "./screenPerson.js";

export type VerifyIdDeps = { uow: UnitOfWork; clock: Clock; kyc: KycProvider; screening: ScreeningProvider; log: Logger };
/** Applying a check needs no provider: ops runs it too (`kyc:decide approve`). */
export type ApplyTier2Deps = { uow: UnitOfWork; clock: Clock; log: Logger };

/**
 * ID tries per user per Lagos day, Tier 2 and recovery together (D6). A Tier 2 try is the NIN lookup and its BVN
 * confirmation together: only its NIN row counts. Document checks are counted apart.
 */
export const ID_LOOKUPS_PER_DAY = 3;

/** Paid ID provider calls per user per rolling 24 h, answered or not (D6): the `kyc:calls:{userId}` bucket. Never refunded. */
export const ID_CALLS_PER_DAY = 10;
const CALLS_WINDOW_MS = 86_400_000;

/**
 * The per-user try guard: longer than a try's three 10 s deadlines (`lookupId`, `confirmId`, `screenPerson`) plus
 * database time, so the daily try count is never raced. It is more than an in-flight lock: it is spent by every try
 * that reaches it, whether or not a lookup follows (the daily cap or a held-number mismatch makes none), and it
 * lasts its whole 60 s even after the try has answered. So any second try within a minute of the last answers
 * RATE_LIMITED ("Wait a minute").
 */
export const LOOKUP_GUARD_MS = 60_000;

/** An open case of these kinds means a person is already looking at the user's identity (pre-flight C9). */
export const IN_REVIEW_CASES: ReadonlySet<CaseKind> = new Set(["person_screen", "document_review", "id_review"]);

const ELEVEN_DIGITS = /^\d{11}$/;

const SAFE = "Your balance and limits are unchanged.";
const TAIL = `${SAFE} Getting paid is never paused by a limit.`;
const tierOff = (requiresBvn: boolean) => refuse("TIER_OFF", `Verifying your ${tier2IdsPhrase(requiresBvn)} isn't available right now. ${SAFE}`);
const notFound = () => refuse("NOT_FOUND", "Not found");
const invalid = (kind: IdKind) => refuse("VALIDATION", `A ${ID_NAMES[kind]} is 11 digits. Check it and try again. ${SAFE}`, { kind });
const sameNumber = () => refuse("VALIDATION", `Your ${ID_NAMES.nin} and ${ID_NAMES.bvn} are different numbers. Check them and try again. ${SAFE}`, { kind: "bvn" });
/** A step the provider cannot answer at all (it is switched off): no retry is promised (R6). */
const notOffered = (kind: IdKind) => refuse("VERIFICATION_UNAVAILABLE", "We can't check this right now. Your balance is safe.", { kind });
/** A step that got no answer this time. `kind` names it; a person screen with no answer names none (R6). */
const unavailable = (kind?: IdKind) =>
  refuse("VERIFICATION_UNAVAILABLE", `We couldn't check your number right now, and this try doesn't count. ${SAFE} Try again shortly.`, kind ? { kind } : undefined);
const inReview = () => refuse("VERIFICATION_IN_REVIEW", `We're already checking your details, and the result will show in Settle. ${SAFE}`);
/** The try cap, per Lagos day. */
const rateLimited = () => refuse("RATE_LIMITED", `You've used today's tries. You can try again after midnight, Lagos time. ${TAIL}`);
/** The call budget: a rolling 24 h, and no try may have been used, so it has its own words (D6). */
const callsUsed = () => refuse("RATE_LIMITED", `You've reached the most checks we can run for you in a day. Try again in 24 hours. ${TAIL}`);
const lookupBusy = () => refuse("RATE_LIMITED", `Wait a minute and try again. ${SAFE}`);
const idNotFound = (kind: IdKind) => refuse("ID_NOT_FOUND", `We couldn't find that ${ID_NAMES[kind]}. Check the number and try again. ${SAFE}`, { kind });
const nameMismatch = () =>
  refuse("ID_MISMATCH", `The name on that ${ID_NAMES.nin} doesn't match the name on your bank account, so we couldn't verify it. ${SAFE}`, { kind: "nin" });
/** A BVN confirmed as another person than the NIN's: final, and no case opens, so it is never an oracle (R1, R5). */
const otherPerson = () =>
  refuse(
    "ID_MISMATCH",
    `That ${ID_NAMES.bvn} doesn't belong to the person on that ${ID_NAMES.nin}, so we couldn't verify it. If your ${ID_NAMES.bvn} and ${ID_NAMES.nin} records differ, email support@settleme.cash. ${SAFE}`,
    { kind: "bvn" },
  );
/** The user already holds a different number of this kind (R4). */
const heldDiffers = (kind: IdKind) => refuse("ID_MISMATCH", `That isn't the ${ID_NAMES[kind]} already on your account. ${SAFE}`, { kind, reason: "held" });
const idInUse = (kind: IdKind) =>
  refuse("ID_IN_USE", `That ${ID_NAMES[kind]} is already verified on another Settle account. ${SAFE} If it's yours, email support@settleme.cash.`, { kind });

/** A tier at or above 2, as `identity_verified` holds it. */
const raised = (tier: number): 2 | 3 => (tier >= 3 ? 3 : 2);
/**
 * The user's tier after a try. Tier 1 only for a try that raised nothing because the flag in force asks for an ID
 * it lacks (a NIN-only try approved after `tier2RequiresBvn` was turned on).
 */
export type Tier = 1 | 2 | 3;

/** A refusal raised inside the apply transaction, so everything it wrote rolls back. `mismatch`: record the try as a mismatch afterwards. */
class Refused extends Error {
  constructor(
    readonly outcome: Outcome<never>,
    readonly mismatch = false,
  ) {
    super("refused");
  }
}

type Verdict = NonNullable<IdentityCheck["confirmVerdict"]>;
/**
 * One Tier 2 try as stored: the anchor (the NIN row, the only row that counts as a try; an unpaired row of either
 * kind from before pairs existed) and the BVN row paired with it, if any. The repo seals the numbers.
 */
type Try = {
  userId: string;
  anchor: { id: string; kind: IdKind; number: string };
  pair: { id: string; number: string; verdict: Verdict | null } | null;
};

/** Writes the try's rows in the caller's transaction: the anchor, then its BVN row (the same status unless `pair` says). */
async function recordTry(r: Repos, t: Try, status: { anchor: CheckStatus; pair?: CheckStatus }, at: Date): Promise<void> {
  const row = (s: CheckStatus) => ({ providerRef: null, status: s, createdAt: at, decidedAt: s === "screen_review" || s === "review" ? null : at });
  await r.compliance.insertCheck({ id: t.anchor.id, userId: t.userId, purpose: "tier2", kind: t.anchor.kind, number: t.anchor.number, ...row(status.anchor), pairCheckId: null, confirmVerdict: null });
  if (t.pair) {
    const s = status.pair ?? status.anchor;
    await r.compliance.insertCheck({ id: t.pair.id, userId: t.userId, purpose: "tier2", kind: "bvn", number: t.pair.number, ...row(s), pairCheckId: t.anchor.id, confirmVerdict: t.pair.verdict });
  }
}

type Gate = { stop: Outcome<{ tier: Tier }> } | { accountNames: string[]; minConfidence: number };

/**
 * Verifies a NIN and a BVN of the same person to raise a Tier 1 user to Tier 2, or adds the ID a Tier 2 or 3 user
 * is missing (D4, D6, D20; R1 to R6, R13). With `tier2RequiresBvn` off the NIN alone is enough (`bvn` null).
 *  1. `tier2Enabled` (TIER_OFF). A user at Tier 2 or above missing no Tier 2 ID gets `ok({ tier })`, and nothing happens.
 *  2. VALIDATION: the NIN is not 11 digits; the BVN is missing while required, is not 11 digits, or is the NIN.
 *  3. A kind the provider cannot answer (`idKinds`, `confirmKinds`) is VERIFICATION_UNAVAILABLE promising no
 *     retry, before anything is spent.
 *  4. An open `IN_REVIEW_CASES` case is VERIFICATION_IN_REVIEW, with nothing spent.
 *  5. One try per user per `LOOKUP_GUARD_MS` (spent even when no lookup follows), then `ID_LOOKUPS_PER_DAY` tries per Lagos day (RATE_LIMITED).
 *  6. A number the user already holds must be the one given, compared by blind index (R4): else a counted NIN
 *     `mismatch` row and ID_MISMATCH "held", with no call. With `bvn` null a held BVN is not compared.
 *  7. One `kyc:calls` event per call the try will make, all spent before the first (RATE_LIMITED, its own words).
 *     Then the NIN lookup (its name must match a verified bank account name), the BVN confirmation against the
 *     NIN's name and date of birth (`confirmVerdict`), and the person screen. A refused or `no_match` BVN is final
 *     (R1): counted, never screened, no case.
 *  8. `match` (or no BVN) and a clear screen: `applyTier2`'s transaction claims and stores every number and raises
 *     the tier. `partial` opens an `id_review` case and a flagged screen a `person_screen` case: the try is held
 *     for a person, with one `verification_review` email, and answers `{ review: true }`.
 * Provider calls run outside any transaction. Nothing personal is logged: only the check id and the outcome.
 */
export async function verifyTier2(deps: VerifyIdDeps, userId: string, i: { nin: string; bvn: string | null }): Promise<Outcome<{ tier: Tier } | { review: true }>> {
  const now = deps.clock.now();
  const bvn = i.bvn;
  const t: Try = { userId, anchor: { id: newId(), kind: "nin", number: i.nin }, pair: bvn === null ? null : { id: newId(), number: bvn, verdict: null } };
  const gate = await deps.uow.run(async (r): Promise<Gate> => {
    const flags = (await r.config.effective("feature_flags", now)).value;
    if (!flags.tier2Enabled) return { stop: tierOff(flags.tier2RequiresBvn) };
    const minConfidence = (await r.config.effective("risk_settings", now)).value.bvnMinConfidence;
    const profile = await r.accounts.getCashoutProfile(userId);
    if (!profile) return { stop: notFound() };
    if (profile.tier >= 2 && missingTier2Ids(await r.compliance.kycStatus(userId), flags.tier2RequiresBvn).length === 0) {
      return { stop: ok({ tier: raised(profile.tier) }) };
    }

    if (typeof i.nin !== "string" || !ELEVEN_DIGITS.test(i.nin)) return { stop: invalid("nin") };
    if (bvn === null ? flags.tier2RequiresBvn : typeof bvn !== "string" || !ELEVEN_DIGITS.test(bvn)) return { stop: invalid("bvn") };
    if (bvn === i.nin) return { stop: sameNumber() };
    // Before anything is spent: a step the provider cannot answer is not a try.
    if (!deps.kyc.manifest.idKinds.includes("nin")) return { stop: notOffered("nin") };
    if (bvn !== null && !deps.kyc.manifest.confirmKinds.includes("bvn")) return { stop: notOffered("bvn") };

    if ((await r.compliance.openCasesOf(userId)).some((c) => IN_REVIEW_CASES.has(c.kind))) return { stop: inReview() };
    // Serialises tries per user (consumeRate holds the bucket's lock), so parallel tries cannot all pass the count below.
    if (!(await r.identity.consumeRate([{ bucket: `kyc:lookup:${userId}`, limit: 1, windowMs: LOOKUP_GUARD_MS }], now))) return { stop: lookupBusy() };
    if ((await r.compliance.countChecksSince(userId, "tier2", ["bvn", "nin"], lagosDayStart(now))) >= ID_LOOKUPS_PER_DAY) return { stop: rateLimited() };

    // After the guard and the cap, so every guess at a held number is bounded (R4).
    const given: Array<[IdKind, string]> = bvn === null ? [["nin", i.nin]] : [["nin", i.nin], ["bvn", bvn]];
    for (const [kind, number] of given) {
      if ((await r.compliance.idNumberMatches(userId, kind, number)) === "differs") {
        // The typed NIN alone, as a counted try; no BVN row and no call.
        await recordTry(r, { ...t, pair: null }, { anchor: "mismatch" }, now);
        deps.log.info("kyc.tier2", { checkId: t.anchor.id, outcome: "held_differs" });
        return { stop: heldDiffers(kind) };
      }
    }

    // Every call this try will make is paid for first, one event each; an event spent stays spent (D6).
    for (let n = 0; n < given.length; n++) {
      if (!(await r.identity.consumeRate([{ bucket: `kyc:calls:${userId}`, limit: ID_CALLS_PER_DAY, windowMs: CALLS_WINDOW_MS }], now))) return { stop: callsUsed() };
    }
    return { accountNames: (await r.accounts.listBankAccountsPublic(userId)).map((a) => a.accountName), minConfidence };
  });
  if ("stop" in gate) return gate.stop;

  /** Writes the try as decided (counted) and logs it. Rows the try never reached are left out. */
  const record = async (status: { anchor: CheckStatus; pair?: CheckStatus }, outcome: string, withPair = true): Promise<void> => {
    await deps.uow.run((r) => recordTry(r, withPair ? t : { ...t, pair: null }, status, deps.clock.now()));
    deps.log.info("kyc.tier2", { checkId: t.anchor.id, outcome });
  };

  let found: Awaited<ReturnType<KycProvider["lookupId"]>>;
  try {
    found = await deps.kyc.lookupId({ kind: "nin", number: i.nin });
  } catch {
    // The error is never logged: an adapter's message may carry the number.
    deps.log.warn("kyc.tier2", { outcome: "lookup_unavailable", result: "throw" });
    return unavailable("nin");
  }
  if (found.kind === "unknown") {
    deps.log.warn("kyc.tier2", { outcome: "lookup_unavailable", result: "unknown" });
    return unavailable("nin");
  }
  // Any definite refusal was an answered (paid) lookup: it counts, so it cannot be repeated without limit.
  if (found.kind === "rejected") {
    await record({ anchor: "not_found" }, "not_found", false);
    return idNotFound("nin");
  }
  const person = found.value;
  // Any verified account may match (D3): names differ between banks only in order and extras, which the rule allows.
  if (!gate.accountNames.some((n) => namesMatch(person.name, n) === "match")) {
    await record({ anchor: "mismatch" }, "mismatch", false);
    return nameMismatch();
  }

  if (t.pair) {
    let confirmed: Awaited<ReturnType<KycProvider["confirmId"]>>;
    try {
      confirmed = await deps.kyc.confirmId({ kind: "bvn", number: t.pair.number, name: person.name, dob: person.dob });
    } catch {
      deps.log.warn("kyc.tier2", { outcome: "confirm_unavailable", result: "throw" });
      return unavailable("bvn");
    }
    // Only a clear "no such number" is final. Any other refusal is our side failing (a bad key, a quota, a
    // malformed request): like no answer, it writes and counts nothing; its call stays spent.
    if (confirmed.kind === "unknown" || (confirmed.kind === "rejected" && confirmed.code !== "NOT_FOUND")) {
      deps.log.warn("kyc.tier2", { outcome: "confirm_unavailable", result: confirmed.kind });
      return unavailable("bvn");
    }
    // A BVN that does not exist, or another person's, is final (R1): counted, never screened, and no case opens.
    if (confirmed.kind === "rejected") {
      await record({ anchor: "mismatch", pair: "not_found" }, "bvn_not_found");
      return idNotFound("bvn");
    }
    t.pair.verdict = confirmVerdict(confirmed.value, gate.minConfidence);
    if (t.pair.verdict === "no_match") {
      await record({ anchor: "mismatch" }, "bvn_no_match");
      return otherPerson();
    }
  }

  const screen = await screenPerson(deps.screening, person);
  if (screen === "unavailable") {
    // No final status fits a try whose screen gave no answer: it writes and counts nothing. A final BVN answer
    // never gets here (R1).
    deps.log.warn("kyc.tier2", { outcome: "screen_unavailable" });
    return unavailable();
  }
  const partial = t.pair?.verdict === "partial";
  if (screen === "review" || partial) {
    const status: CheckStatus = screen === "review" ? "screen_review" : "review";
    const kinds: CaseKind[] = [...(partial ? (["id_review"] as const) : []), ...(screen === "review" ? (["person_screen"] as const) : [])];
    await deps.uow.run(async (r) => {
      const at = deps.clock.now();
      // The numbers are kept (sealed) on the rows, so ops can approve the try later with `applyTier2`.
      await recordTry(r, t, { anchor: status }, at);
      for (const kind of kinds) await r.compliance.openCase({ id: newId(), userId, kind, subjectId: t.anchor.id, openedAt: at });
      const payload: CompliancePayload = { template: "verification_review", userId, checkId: t.anchor.id };
      await r.outbox.enqueue({ topic: NOTIFY_COMPLIANCE, key: `verification_review:${t.anchor.id}`, payload, availableAt: at });
    });
    deps.log.info("kyc.tier2", { checkId: t.anchor.id, outcome: status });
    return ok({ review: true as const });
  }
  return apply(deps, t, true);
}

/**
 * Applies a cleared Tier 2 try in one transaction, holding the user's row lock so concurrent verifications run one
 * at a time: claim every number of the try for this user (one ID, one account), store them, mark the rows
 * `matched`, raise the tier with `tierFor` under the flag in force now (never lowering it; a user below Tier 2
 * reaches it only with every Tier 2 ID the flag asks for; R3: Tier 3 also needs an approved document, counted only
 * for a user already at Tier 2) and, if it rose, queue `identity_verified` (kind `nin_bvn` for a pair).
 *  - `taken` is ID_IN_USE; a different number of the same kind already held is ID_MISMATCH "held". Both roll back,
 *    so nothing is claimed, and leave the try's rows `mismatch`.
 *  - `fresh`: the try is new (the clear path of `verifyTier2`) and inserted here; otherwise its rows are stored in
 *    `screen_review` or `review`, and a try already `matched` was applied before: the same answer, nothing written.
 */
async function apply(deps: ApplyTier2Deps, t: Try, fresh: boolean): Promise<Outcome<{ tier: Tier }>> {
  const ids: Array<{ kind: IdKind; number: string }> = [t.anchor, ...(t.pair ? [{ kind: "bvn" as const, number: t.pair.number }] : [])];
  const rows = [t.anchor.id, ...(t.pair ? [t.pair.id] : [])];
  try {
    return await deps.uow.run(async (r) => {
      const now = deps.clock.now();
      const profile = await r.accounts.lockCashoutProfile(t.userId);
      if (!profile) throw new Refused(notFound());
      if (!fresh) {
        const stored = await r.compliance.checkById(t.anchor.id);
        if (stored?.status === "matched") {
          // Applied before. Answer the tier as it is now. Below Tier 2 that is right only for a try applied under a
          // flag asking for an ID it lacks (it raised nothing); a user since put back below Tier 2 is for ops.
          if (profile.tier < 2) {
            const held = t.pair === null && missingTier2Ids(await r.compliance.kycStatus(t.userId), (await r.config.effective("feature_flags", now)).value.tier2RequiresBvn).length > 0;
            if (!held) throw new Refused(refuse("CONFLICT", "That check was applied, but the account is no longer above Tier 1."));
          }
          return ok({ tier: profile.tier as Tier });
        }
        if (stored?.status !== "screen_review" && stored?.status !== "review") throw new Refused(refuse("CONFLICT", "That check was already decided."));
      }
      for (const id of ids) {
        const claim = await r.compliance.claimVerifiedId(id.kind, id.number, t.userId, now);
        if (claim === "taken") throw new Refused(idInUse(id.kind), true);
        // The user already holds a different verified number of this kind.
        if (claim === "already_set") throw new Refused(heldDiffers(id.kind), true);
        if ((await r.compliance.setIdNumber(t.userId, id.kind, id.number, now)) === "already_set") throw new Refused(heldDiffers(id.kind), true);
      }
      if (fresh) await recordTry(r, t, { anchor: "matched" }, now);
      else {
        for (const id of rows) {
          if (!(await r.compliance.decideCheck(id, "matched", now))) throw new Refused(refuse("CONFLICT", "That check was already decided."));
        }
      }

      // Read after the numbers above are stored, under the flag in force now: a decision uses today's rules. A
      // user below Tier 2 reaches it only once every Tier 2 ID the flag asks for is on file (a NIN-only try made
      // with the flag off and approved after it was turned on stores the NIN and raises nothing). Tier 3 also
      // waits for an approved document (R3), counted only for a user already at Tier 2: one raised from Tier 1
      // (after `id:release`) never reaches Tier 3 on a document approved before.
      const kyc = await r.compliance.kycStatus(t.userId);
      const requiresBvn = (await r.config.effective("feature_flags", now)).value.tier2RequiresBvn;
      const complete = missingTier2Ids(kyc, requiresBvn).length === 0;
      const tier = tierFor({
        tier2Check: profile.tier >= 2 || complete,
        tier2IdsComplete: complete,
        documentApproved: profile.tier >= 2 && (await r.compliance.hasApprovedTier3Document(t.userId)),
        hasAddress: kyc.hasAddress,
      });
      if (tier > profile.tier) {
        await r.accounts.setTier(t.userId, tier);
        const payload: CompliancePayload = {
          template: "identity_verified",
          userId: t.userId,
          checkId: t.anchor.id,
          kind: t.pair ? "nin_bvn" : t.anchor.kind,
          tier: raised(tier),
          verifiedAt: now.toISOString(),
        };
        await r.outbox.enqueue({ topic: NOTIFY_COMPLIANCE, key: `identity_verified:${t.anchor.id}`, payload, availableAt: now });
      }
      deps.log.info("kyc.tier2", { checkId: t.anchor.id, outcome: "matched" });
      return ok({ tier: Math.max(tier, profile.tier) as Tier });
    });
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    if (e.mismatch) {
      await deps.uow.run(async (r) => {
        const at = deps.clock.now();
        if (fresh) await recordTry(r, t, { anchor: "mismatch" }, at);
        else for (const id of rows) await r.compliance.decideCheck(id, "mismatch", at);
      });
      deps.log.info("kyc.tier2", { checkId: t.anchor.id, outcome: "mismatch" });
    }
    return e.outcome;
  }
}

type IdRow = IdentityCheck & { userId: string; number: string; kind: IdKind };
const isTier2IdRow = (x: IdentityCheck | null): x is IdRow => x !== null && x.purpose === "tier2" && x.userId !== null && x.number !== null && (x.kind === "bvn" || x.kind === "nin");

/**
 * The try a Tier 2 ID check belongs to, given either row: its anchor (the NIN row: a BVN row's `pairCheckId`, or
 * the row itself when unpaired) and the anchor's BVN row, if any. Null for anything else.
 */
export async function tier2TryOf(r: Repos, checkId: string): Promise<{ anchor: IdRow; pair: IdRow | null } | null> {
  if (!isId(checkId)) return null;
  const c = await r.compliance.checkById(checkId);
  if (!isTier2IdRow(c)) return null;
  if (c.pairCheckId === null) {
    const pair = await r.compliance.pairOf(c.id);
    return { anchor: c, pair: isTier2IdRow(pair) ? pair : null };
  }
  const anchor = await r.compliance.checkById(c.pairCheckId);
  return isTier2IdRow(anchor) ? { anchor, pair: c } : null;
}

/**
 * The Tier 2 apply step on its own, for a try a person cleared (ops `kyc:decide approve`, pre-flight C9): the same
 * transaction as the clear path of `verifyTier2`, reading the numbers from the rows. Either row of a pair names the
 * try. Idempotent: a try already applied answers `ok` again and writes nothing. An unknown check, or one that is
 * not a Tier 2 ID check, is NOT_FOUND; one decided otherwise (a mismatch, say) is CONFLICT.
 */
export async function applyTier2(deps: ApplyTier2Deps, checkId: string): Promise<Outcome<{ tier: Tier }>> {
  const found = await deps.uow.run((r) => tier2TryOf(r, checkId));
  if (!found) return notFound();
  const { anchor, pair } = found;
  return apply(
    deps,
    { userId: anchor.userId, anchor: { id: anchor.id, kind: anchor.kind, number: anchor.number }, pair: pair && { id: pair.id, number: pair.number, verdict: pair.confirmVerdict } },
    false,
  );
}
