import { newId, ok, type Outcome } from "@settle/contracts";
import { missingTier2Ids, namesMatch, tierFor } from "@settle/domain";
import type { AuditRow, CaseKind, CheckKind, Clock, DocumentCursor, IdentityCheck, KycProvider, Logger, PendingDocument, RecoveryAttempt, Repos, ScreeningProvider, UnitOfWork } from "@settle/ports";
import { isId } from "../links/links.js";
import { refuse } from "../payouts/refusal.js";
import { releasedAttemptOver } from "../recovery/unfrozen.js";
import { NOTIFY_COMPLIANCE, type CompliancePayload } from "./notices.js";
import { screenPerson } from "./screenPerson.js";
import { applyTier2, tier2TryOf } from "./verifyId.js";

/**
 * `completeRecovery` (Task 8) finishes an attempt whose document was approved; it advances only an attempt at
 * `awaiting_review`, so calling it early changes nothing. Absent, an approved recovery document only records
 * `identity_passed_at`, and `recoveryVerify` completes it.
 */
export type SettleCheckDeps = { uow: UnitOfWork; clock: Clock; log: Logger; completeRecovery?: (attemptId: string) => Promise<unknown> };
export type DocumentPollDeps = SettleCheckDeps & { kyc: KycProvider; screening: ScreeningProvider };

/** The most document checks one poll pass asks about. */
export const DOCUMENT_POLL_BATCH = 50;
/** A document still pending after this long gets a `document_review` case, once. */
export const DOCUMENT_REVIEW_AFTER_MS = 72 * 3_600_000;
/** Who closes a case the poll settled (`closed_by`): no person, so no audit row. */
const POLL_ACTOR = "kyc-poll";

type Check = Pick<IdentityCheck, "id" | "userId" | "purpose">;
type RefusedKind = NonNullable<Extract<CompliancePayload, { template: "verification_review" }>["refusedKind"]>;
/** A pending document as the poll reads it: always a document. */
const asDocument = (d: PendingDocument): Check & { kind: CheckKind } => ({ ...d, kind: "document" });
/** What a console decision adds to its audit row (D17): the admin, the request, how they signed in, the category. */
export type DecisionAudit = Pick<AuditRow, "adminId" | "requestId" | "auth" | "category">;
/** Who decided, for the case and the audit: a person (`audit`, with `extra` from the console) or the poll. */
type By = { actor: string; note: string | null; audit: string | null; extra?: DecisionAudit };
const byPoll: By = { actor: POLL_ACTOR, note: null, audit: null };

/** What a recovery document may be matched and completed against (D11, pre-flight C7), or null: reject it. */
async function recoveryTarget(r: Repos, c: Check): Promise<{ attempt: RecoveryAttempt; accountName: string } | null> {
  if (c.userId === null) return null;
  const attempt = await r.recovery.attemptByDocumentCheck(c.id);
  if (!attempt || attempt.userId !== c.userId || attempt.bankAccountId === null || attempt.step === "dead") return null;
  // The step-1 account, which must still be one verified account of this user (verified accounts only are listed).
  const account = (await r.accounts.listBankAccountsPublic(c.userId)).find((a) => a.id === attempt.bankAccountId);
  return account ? { attempt, accountName: account.accountName } : null;
}

/** The case kinds about one check (for a Tier 2 try, its anchor): one decision closes them all. */
export const REVIEW_KINDS: ReadonlySet<CaseKind> = new Set(["document_review", "person_screen", "id_review"]);

/** Closes the user's open review cases about this check and, for a person's decision, writes its audit row. */
async function closeCasesOf(r: Repos, c: Check, by: By, at: Date): Promise<void> {
  if (c.userId !== null) {
    for (const k of await r.compliance.openCasesOf(c.userId)) {
      if (k.subjectId === c.id && REVIEW_KINDS.has(k.kind)) await r.compliance.closeCase(k.id, by.actor, by.note, at);
    }
  }
  if (by.audit) await r.compliance.audit({ ...by.extra, at, actor: by.actor, action: by.audit, subjectId: c.id, note: by.note });
}

async function enqueueNotice(r: Repos, key: string, payload: CompliancePayload, at: Date): Promise<void> {
  await r.outbox.enqueue({ topic: NOTIFY_COMPLIANCE, key, payload, availableAt: at });
}

/**
 * Which refusal email a check gets (`refusedKind`): a document's, a Tier 2 pair's whose records did not agree (its
 * anchor has an `id_review` case, open or closed by this decision), or an ID's held by the person screen.
 */
async function refusedKindOf(r: Repos, c: Check & { kind: CheckKind }): Promise<RefusedKind> {
  if (c.kind === "document") return "document";
  return c.userId !== null && (await r.compliance.caseExists(c.userId, "id_review", c.id)) ? "id_pair" : "id";
}

/** The refusal email of a check, keyed `verification_review:{checkId}:refused`. */
async function enqueueRefusal(r: Repos, c: Check & { kind: CheckKind }, userId: string, at: Date): Promise<void> {
  const refusedKind = await refusedKindOf(r, c);
  await enqueueNotice(r, `verification_review:${c.id}:refused`, { template: "verification_review", userId, checkId: c.id, refused: true, refusedKind }, at);
}

/** The steps a recovery waiting on its document can be at: a rejected document ends it from any of them. */
const DOCUMENT_WAITING_STEPS = ["contact", "verify", "awaiting_review"] as const;

/**
 * Rejects a check (for a Tier 2 try, its anchor, and its BVN row with it), closes its cases and tells the person.
 * The refusal is told only to a signed-in person checking their own tier; a recovery stays silent: its attempt is
 * moved to `dead` in the same transaction (from `contact`, `verify` or `awaiting_review`), so the page shows the
 * ended attempt instead of waiting for an outcome that never comes. False if the check was already final.
 */
async function refuseCheck(r: Repos, c: Check & { kind: CheckKind }, by: By, at: Date): Promise<boolean> {
  if (!(await r.compliance.decideCheck(c.id, "rejected", at))) return false;
  if (c.kind !== "document") {
    const pair = await r.compliance.pairOf(c.id);
    if (pair) await r.compliance.decideCheck(pair.id, "rejected", at);
  }
  if (c.purpose === "recovery") {
    const attempt = await r.recovery.attemptByDocumentCheck(c.id);
    if (attempt && (await r.recovery.advanceAttempt(attempt.id, DOCUMENT_WAITING_STEPS, { step: "dead" }))) await releasedAttemptOver(r, attempt.id, at);
  }
  await closeCasesOf(r, c, by, at);
  if (c.userId !== null && c.purpose !== "recovery") await enqueueRefusal(r, c, c.userId, at);
  return true;
}

/**
 * Approves a document check in the caller's transaction and applies it:
 *  - `tier3`: the tier from `tierFor` (Tier 2 still held, the document approved, the address on file), raised
 *    only, with `identity_verified` (kind `document`) when it rose. The user's row lock is taken first.
 *  - `recovery`: `identity_passed_at` on the attempt (set once). A check whose attempt is gone, has no user or
 *    an account that is not one verified account of that user is rejected instead (pre-flight C7).
 * Answers null if the check was already final (nothing is applied twice).
 */
async function approveDocument(r: Repos, c: Check & { kind: CheckKind }, by: By, at: Date): Promise<{ status: "approved"; attemptId: string | null } | { status: "rejected" } | null> {
  if (c.purpose === "recovery") {
    const target = await recoveryTarget(r, c);
    // A person's approval that turned into a rejection is audited as what happened.
    if (!target) return (await refuseCheck(r, c, by.audit ? { ...by, audit: `${by.audit}:rejected_no_target` } : by, at)) ? { status: "rejected" } : null;
    if (!(await r.compliance.decideCheck(c.id, "approved", at))) return null;
    if (target.attempt.identityPassedAt === null) {
      await r.recovery.advanceAttempt(target.attempt.id, ["contact", "verify", "awaiting_review"], { identityPassedAt: at });
    }
    await closeCasesOf(r, c, by, at);
    return { status: "approved", attemptId: target.attempt.id };
  }
  if (c.userId === null) return null; // a tier3 check always has a user (a database check)
  const profile = await r.accounts.lockCashoutProfile(c.userId);
  if (!profile || !(await r.compliance.decideCheck(c.id, "approved", at))) return null;
  // A user put back below Tier 2 since submitting (ops `id:release`) gets nothing from the document alone, and one
  // missing a Tier 2 ID the flag in force asks for stays at Tier 2 until it is added (R3).
  const kyc = await r.compliance.kycStatus(c.userId);
  const requiresBvn = (await r.config.effective("feature_flags", at)).value.tier2RequiresBvn;
  const tier = tierFor({ tier2Check: profile.tier >= 2, tier2IdsComplete: missingTier2Ids(kyc, requiresBvn).length === 0, documentApproved: true, hasAddress: kyc.hasAddress });
  if (tier > profile.tier) {
    await r.accounts.setTier(c.userId, tier);
    await enqueueNotice(r, `identity_verified:${c.id}`, { template: "identity_verified", userId: c.userId, checkId: c.id, kind: "document", tier: tier >= 3 ? 3 : 2, verifiedAt: at.toISOString() }, at);
  }
  await closeCasesOf(r, c, by, at);
  return { status: "approved", attemptId: null };
}

/** Finishes a recovery whose document was approved (Task 8); idempotent per attempt. */
async function complete(deps: SettleCheckDeps, attemptId: string | null): Promise<void> {
  if (attemptId && deps.completeRecovery) await deps.completeRecovery(attemptId);
}

/** Holds a document for a person: `review`, a `document_review` case and, for a Tier 3 check, `verification_review`. */
async function holdForReview(deps: DocumentPollDeps, d: PendingDocument, caseId: string): Promise<void> {
  const held = await deps.uow.run(async (r) => {
    const at = deps.clock.now();
    if (!(await r.compliance.decideCheck(d.id, "review", at))) return false;
    if (d.userId !== null) {
      await r.compliance.openCase({ id: caseId, userId: d.userId, kind: "document_review", subjectId: d.id, openedAt: at });
      if (d.purpose === "tier3") await enqueueNotice(r, `verification_review:${d.id}`, { template: "verification_review", userId: d.userId, checkId: d.id }, at);
    }
    return true;
  });
  if (held) deps.log.info("kyc.document", { checkId: d.id, outcome: "review" });
}

/**
 * A document still pending after `DOCUMENT_REVIEW_AFTER_MS` gets one `document_review` case, ever. A check with
 * no user gets none, and nor does one decided since the pass read it (re-read in the same transaction).
 */
async function caseIfStale(deps: DocumentPollDeps, d: PendingDocument, caseId: string): Promise<void> {
  const userId = d.userId;
  if (userId === null || deps.clock.now().getTime() - d.createdAt.getTime() < DOCUMENT_REVIEW_AFTER_MS) return;
  const opened = await deps.uow.run(async (r) => {
    if ((await r.compliance.checkById(d.id))?.status !== "pending") return false;
    if (await r.compliance.caseExists(userId, "document_review", d.id)) return false;
    return r.compliance.openCase({ id: caseId, userId, kind: "document_review", subjectId: d.id, openedAt: deps.clock.now() });
  });
  if (opened) deps.log.warn("kyc.document", { checkId: d.id, caseId, outcome: "stale" });
}

/** One pending document. Returns whether it was answered cleanly (not `unknown`, not an unanswered screen). */
async function pollOne(deps: DocumentPollDeps, d: PendingDocument, newCaseId: () => string): Promise<boolean> {
  let names: string[];
  if (d.purpose === "recovery") {
    const target = await deps.uow.run((r) => recoveryTarget(r, d));
    if (!target) {
      // Never completes, whatever the provider says; nobody is told (no case: there may be no user).
      if (await deps.uow.run((r) => refuseCheck(r, asDocument(d), byPoll, deps.clock.now()))) deps.log.info("kyc.document", { checkId: d.id, outcome: "rejected_no_target" });
      return true;
    }
    names = [target.accountName];
  } else {
    const userId = d.userId;
    if (userId === null) return true;
    names = (await deps.uow.run((r) => r.accounts.listBankAccountsPublic(userId))).map((a) => a.accountName);
  }

  if (d.providerRef === null) {
    await caseIfStale(deps, d, newCaseId());
    return true;
  }
  let result: Awaited<ReturnType<KycProvider["documentResult"]>>;
  try {
    result = await deps.kyc.documentResult(d.providerRef);
  } catch {
    // The error is never logged: an adapter's message could carry personal data.
    result = { kind: "unknown", evidence: "threw" };
  }
  if (result.kind !== "ok") {
    deps.log.warn("kyc.document", { checkId: d.id, outcome: result.kind === "unknown" ? "result_unavailable" : "result_refused" });
    await caseIfStale(deps, d, newCaseId());
    // A refusal is an answer (the provider knows no such check): the 72-hour case brings a person.
    return result.kind === "rejected";
  }

  const { status, name } = result.value;
  if (status === "pending") {
    await caseIfStale(deps, d, newCaseId());
    return true;
  }
  if (status === "rejected") {
    if (await deps.uow.run((r) => refuseCheck(r, asDocument(d), byPoll, deps.clock.now()))) deps.log.info("kyc.document", { checkId: d.id, outcome: "rejected" });
    return true;
  }
  // A provider may carry its verdict in the stored reference without authenticating it; that is safe only while such
  // a provider returns no name, so this check always holds the document for a person. If a provider that does so ever
  // returns a name, its verdict must be authenticated first, or approval rests on an unauthenticated reference.
  if (status === "review" || name === null || !names.some((n) => namesMatch(name, n) === "match")) {
    await holdForReview(deps, d, newCaseId());
    return true;
  }
  // The person screen as for Tier 2 (D2). No date of birth comes with a document.
  const screen = await screenPerson(deps.screening, { name, dob: null });
  if (screen === "unavailable") {
    deps.log.warn("kyc.document", { checkId: d.id, outcome: "screen_unavailable" });
    await caseIfStale(deps, d, newCaseId());
    return false;
  }
  if (screen === "review") {
    await holdForReview(deps, d, newCaseId());
    return true;
  }
  const done = await deps.uow.run((r) => approveDocument(r, asDocument(d), byPoll, deps.clock.now()));
  if (done) deps.log.info("kyc.document", { checkId: d.id, outcome: done.status });
  if (done?.status === "approved") await complete(deps, done.attemptId);
  return true;
}

/** Where the next pass starts; `pollDocuments` moves it. */
export type DocumentPollCursor = { after?: DocumentCursor | undefined };
export type DocumentPollOptions = { limit?: number; cursor?: DocumentPollCursor };

/**
 * One pass of the document poll (worker loop `kycPoll`), for at most `limit` pending document checks, oldest
 * first. For each, the provider's result:
 *  - `approved`, the name matching (Tier 3: any verified bank account name; recovery: only the attempt's step-1
 *    account) and the person screen clear: the check is `approved` and applied (see `approveDocument`).
 *  - `approved` with a mismatch or no name, `review`, or a flagged screen: `review`, a `document_review` case and,
 *    for Tier 3, `verification_review`.
 *  - `rejected`: `rejected` and, for Tier 3, the refusal email.
 *  - `pending`, `unknown`, or a screen with no answer: left alone; after 72 hours a `document_review` case, once.
 * A recovery check with no user, no attempt (none, or purged), a dead attempt, or an attempt whose account is
 * not one verified account of that user is rejected at once and never completes (pre-flight C7).
 *
 * With `opts.cursor`, each pass reads the page after the last check of the previous one, and a short page starts
 * the next pass from the oldest again, so checks that never resolve cannot starve the ones behind them; the
 * caller keeps the cursor between passes (`createKycPoll`).
 *
 * Follows the poll contract: one check's failure is logged (ids only) and the pass goes on, and the answer is
 * false if any check threw, came back `unknown`, or had no screen answer, so only a clean pass beats the
 * heartbeat and a provider outage shows as a stale `kyc` loop.
 */
export async function pollDocuments(deps: DocumentPollDeps, opts: DocumentPollOptions = {}): Promise<boolean> {
  const limit = opts.limit ?? DOCUMENT_POLL_BATCH;
  const pending = await deps.uow.run((r) => r.compliance.pendingDocuments(limit, opts.cursor?.after));
  const last = pending.at(-1);
  if (opts.cursor) opts.cursor.after = last && pending.length === limit ? { createdAt: last.createdAt, id: last.id } : undefined;
  let clean = true;
  for (const d of pending) {
    try {
      clean = (await pollOne(deps, d, newId)) && clean;
    } catch (e) {
      deps.log.error("kyc.poll", { checkId: d.id, outcome: "error", errorName: e instanceof Error ? e.name : "Error" });
      clean = false;
    }
  }
  return clean;
}

/**
 * A person's decision on a check (`ops kyc:decide`, the fake-only test route), audited as `kyc:decide:{decision}`
 * with the actor and the note. It accepts a document check that is `pending` or in `review`, or a Tier 2 ID try
 * held for a person (`screen_review` or `review`, pre-flight C9). Either row of a NIN and BVN pair names the try,
 * and the decision is about its anchor (the NIN row): its cases, its audit row and its refusal email. Every
 * decision closes every open review case of the check. Safe to run again: a decision already made answers the
 * same and writes nothing; the other decision is CONFLICT.
 *  - approve, document: the same effect as an automatic approval (`approveDocument`); a recovery document with no
 *    attempt (or no user, or no verified account) is rejected instead, and the answer says so.
 *  - approve, ID try: `applyTier2` (its own transaction: claim the numbers, store them, raise the tier), then a
 *    second transaction under the user's row lock closes the cases and audits, once: a re-run after a crash between
 *    the two finds the try `matched` and finishes the audit. ID_IN_USE or ID_MISMATCH leaves the try a `mismatch`:
 *    the cases close, the audit names the outcome (`kyc:decide:approve:id_in_use`), the person gets the refusal,
 *    and the refusal is returned. A `mismatch` found with a case still open is finished the same way. A reject that
 *    decided the try first (between the claim and the `mismatch`) is CONFLICT, not audited again.
 *  - The audit action names the outcome when it differs from the decision (`kyc:decide:approve:rejected_no_target`).
 *  - reject: `rejected` (both rows of a pair), and the refusal email for a tier check (`refusedKind`).
 */
export async function settleCheck(
  deps: SettleCheckDeps,
  checkId: string,
  decision: "approve" | "reject",
  by: { actor: string; note: string | null; audit?: DecisionAudit },
): Promise<Outcome<{ status: "approved" | "matched" | "rejected" }>> {
  if (!isId(checkId)) return notFound();
  const given = await deps.uow.run((r) => r.compliance.checkById(checkId));
  if (!given) return notFound();
  const action = `kyc:decide:${decision}`;
  const who: By = { actor: by.actor, note: by.note, audit: action, ...(by.audit ? { extra: by.audit } : {}) };
  const idCheck = given.kind === "bvn" || given.kind === "nin";
  // A Tier 2 try is decided once, on its anchor, whichever of its rows was named.
  const found = idCheck ? await deps.uow.run((r) => tier2TryOf(r, given.id)) : null;
  if (idCheck && found === null) return conflict("Only a Tier 2 ID check held for review can be decided.");
  const c: IdentityCheck = found?.anchor ?? given;
  const idUser = found?.anchor.userId ?? null;

  if (decision === "reject") {
    const out = await deps.uow.run(async (r) => {
      if (await refuseCheck(r, c, who, deps.clock.now())) return "rejected" as const;
      return (await r.compliance.checkById(c.id))?.status;
    });
    if (out !== "rejected") return conflict(`That check is already ${out ?? "gone"}.`);
    deps.log.info("kyc.decide", { checkId: c.id, outcome: "rejected" });
    return ok({ status: "rejected" });
  }

  if (idUser !== null) {
    // Only a try a person was asked about: a `matched` try is a retry only if one of its review cases exists.
    if (c.status === "matched") {
      const held = await deps.uow.run(async (r) => (await r.compliance.caseExists(idUser, "person_screen", c.id)) || (await r.compliance.caseExists(idUser, "id_review", c.id)));
      if (!held) return conflict("That check was never held for review.");
    }
    /**
     * Closes the try's cases and audits the decision as `outcome`, once whatever the outcome (`audited` matches
     * `kyc:decide:approve:*`), under the user's row lock so re-runs serialise. A refusal also tells the person,
     * as a reject does, and only for a try that is really a `mismatch`: a concurrent reject decided it first
     * otherwise, and the answer is its status. `onlyIfOpen`: finish only a try whose case is still open (a
     * half-settled re-run). True if it settled now, false if it was settled before.
     */
    const settle = (outcome: string, refused: boolean, onlyIfOpen = false): Promise<boolean | { status: string }> =>
      deps.uow.run(async (r) => {
        await r.accounts.lockCashoutProfile(idUser);
        if (await r.compliance.audited(action, c.id)) return false;
        if (refused) {
          const status = (await r.compliance.checkById(c.id))?.status ?? "gone";
          if (status !== "mismatch") return { status };
        }
        if (onlyIfOpen && !(await r.compliance.openCasesOf(idUser)).some((k) => k.subjectId === c.id)) return false;
        const at = deps.clock.now();
        await closeCasesOf(r, c, { ...who, audit: outcome }, at);
        if (refused) await enqueueRefusal(r, c, idUser, at);
        return true;
      });

    const applied = await applyTier2(deps, c.id);
    if (applied.kind === "ok") {
      await settle(action, false);
      deps.log.info("kyc.decide", { checkId: c.id, outcome: "matched" });
      return ok({ status: "matched" });
    }
    if (applied.kind === "rejected" && (applied.code === "ID_IN_USE" || applied.code === "ID_MISMATCH")) {
      // The apply step made the try a `mismatch`: the decision is final, so its cases close and it is audited.
      const settled = await settle(`${action}:${applied.code.toLowerCase()}`, true);
      if (typeof settled === "object") return conflict(`That check is already ${settled.status}.`);
      deps.log.info("kyc.decide", { checkId: c.id, outcome: applied.code });
      return applied;
    }
    // Decided before. A `mismatch` whose case is still open was left half-settled (a crash between the apply
    // step and the audit): finish it now.
    const status = (await deps.uow.run((r) => r.compliance.checkById(c.id)))?.status;
    if (status === "mismatch" && (await settle(`${action}:mismatch`, true, true)) === true) {
      deps.log.info("kyc.decide", { checkId: c.id, outcome: "mismatch_settled" });
      return conflict("That check is a mismatch: it can't be approved. Its case is now closed.");
    }
    return applied;
  }

  const done = await deps.uow.run(async (r) => {
    const out = await approveDocument(r, c, who, deps.clock.now());
    if (out) return out;
    // Already final: the same decision is a no-op, the other one a conflict.
    const now = await r.compliance.checkById(c.id);
    if (now?.status !== "approved") return { conflict: now?.status ?? "gone" };
    const target = c.purpose === "recovery" ? await recoveryTarget(r, c) : null;
    return { status: "approved" as const, attemptId: target?.attempt.id ?? null };
  });
  if ("conflict" in done) return conflict(`That check is already ${done.conflict}.`);
  deps.log.info("kyc.decide", { checkId: c.id, outcome: done.status });
  if (done.status === "approved") await complete(deps, done.attemptId);
  return ok({ status: done.status });
}

const notFound = () => refuse("NOT_FOUND", "No such check.");
const conflict = (why: string) => refuse("CONFLICT", why);
