import { newId, ok, type Outcome, type RecoveryStep } from "@settle/contracts";
import { namesMatch } from "@settle/domain";
import type { BankDirectory, CheckStatus, Clock, ContactRef, IdKind, KycProvider, Logger, Notifier, RandomSource, RecoveryAttempt, RecoveryAttemptStep, Repos, UnitOfWork } from "@settle/ports";
import { createHmac } from "node:crypto";
import { DOCUMENT_NAME, ID_NAMES } from "../compliance/country.js";
import { DOCUMENT_GUARD_MS, DOCUMENTS_PER_DAY, isUploadImage } from "../compliance/verifyDocument.js";
import { ID_CALLS_PER_DAY, ID_LOOKUPS_PER_DAY, LOOKUP_GUARD_MS } from "../compliance/verifyId.js";
import { CODE_TTL_MS } from "../identity/codes.js";
import { normalizeContact, type Contact } from "../identity/contact.js";
import { hexEqual, sha256Hex } from "../identity/crypto.js";
import { refuse } from "../payouts/refusal.js";
import { contactInUse, finishRecovery, identityProved, recoveryExpired, recoveryOff, recoveryOn } from "./complete.js";

/**
 * Everything the recovery steps need. No user id ever comes in: the attempt is found by its token (the
 * `settle_recovery` cookie), and the user it resolved is never answered.
 */
export type RecoveryDeps = {
  uow: UnitOfWork;
  clock: Clock;
  random: RandomSource;
  notifier: Notifier;
  /** Keys the code HMAC, as for sign-in codes. */
  pepper: string;
  banks: BankDirectory;
  kyc: KycProvider;
  log: Logger;
  /** Env NOT_ME_TOKEN_SECRET. Without it recovery is off (RECOVERY_OFF, pre-flight C2). Never logged. */
  notMeTokenSecret: string | undefined;
};

/** Failed identity tries before an attempt is `dead` (the bank account's own daily cap applies across attempts). */
export const RECOVERY_IDENTITY_TRIES = 3;
/** Wrong guesses one code survives (the sign-in code rules). */
export const RECOVERY_CODE_TRIES = 3;
const DAY_MS = 86_400_000;
const MIN = 60_000;

const ELEVEN_DIGITS = /^\d{11}$/;
const CODE_RE = /^\d{6}$/;
const SAFE = "Your money is safe.";

/**
 * Whether recovery by a photo of an ID is offered: the provider checks documents and reports the name a document
 * shows, which the poll matches against the step-1 account (D11). Without the name a person approving the check would
 * have nothing to compare (the images are not kept), so the route is not offered at all. It depends on the provider
 * only, so it is the same for every account and every attempt.
 */
export const recoveryPhotoOffered = (kyc: Pick<KycProvider, "manifest">): boolean => kyc.manifest.documents && kyc.manifest.documentNames;

/**
 * The `recover.id` refusal. Every failed try answers exactly this, whatever failed and whoever the account is (D10),
 * and it tells everyone to wait a minute, because a try within the minute is refused and counted. It names the photo
 * route only when that route is offered (`recoveryPhotoOffered`).
 */
const noMatchText = (photo: boolean): string =>
  `We couldn't match these details to a Settle account. Check the bank account and number${photo ? ", or use a photo of your ID" : ""}. Wait a minute before you try again. ${SAFE}`;
/** The third failure ends the attempt (`detail.step` "dead"), for a null user as for a real one. */
const noMatch = (dead: boolean, photo: boolean) => refuse("RECOVERY_NO_MATCH", noMatchText(photo), dead ? { step: "dead" } : undefined);
/** A step out of order. Its step is answered, except the internal `bank`. */
const wrongStep = (s: RecoveryAttemptStep) => refuse("CONFLICT", `That step isn't open on this recovery. ${SAFE}`, s === "bank" ? undefined : { step: s });
const badKind = () => refuse("VALIDATION", `Choose your ${ID_NAMES.nin} or ${ID_NAMES.bvn}.`);
const badNumber = (kind: IdKind) => refuse("VALIDATION", `A ${ID_NAMES[kind]} is 11 digits. Check it and try again.`, { kind });
const badBank = () => refuse("VALIDATION", "Choose your bank and enter your 10-digit account number.");
const bankUnresolved = () => refuse("BANK_ACCOUNT_UNRESOLVED", "We couldn't find that bank account. Check the bank and the number and try again.");
const bankUnavailable = () => refuse("PROVIDER_UNAVAILABLE", `We couldn't check that bank account right now. Try again shortly. ${SAFE}`);
/**
 * The provider cannot answer this kind at all, or the photo route is not offered (`recoveryPhotoOffered`): no try is
 * spent and no retry is promised (R6). It names the other ways in instead, the same words for every account. The web
 * shows this message as it comes.
 */
const notOffered = (kind: IdKind | "document", photo: boolean) =>
  kind === "document"
    ? refuse("VERIFICATION_UNAVAILABLE", `We can't check a photo of your ID right now. Use your ${ID_NAMES.nin} or ${ID_NAMES.bvn} instead. ${SAFE}`, { kind })
    : refuse(
        "VERIFICATION_UNAVAILABLE",
        `We can't check a ${ID_NAMES[kind]} right now. Use your ${ID_NAMES[kind === "nin" ? "bvn" : "nin"]} if you verified one${photo ? ", or a photo of your ID" : ""}. ${SAFE}`,
        { kind },
      );
/** No answer this time: no try is spent. The same for every account (D6, pre-flight C8). */
const unavailable = (kind?: IdKind) =>
  refuse("VERIFICATION_UNAVAILABLE", `We couldn't check that right now, and this try doesn't count. Try again shortly. ${SAFE}`, kind ? { kind } : undefined);
const uploadInvalid = () => refuse("UPLOAD_INVALID", `Each photo must be a JPEG or PNG of at most 5 MB. Take them again and try once more. ${SAFE}`);
const unreadable = () => refuse("UPLOAD_INVALID", `We couldn't use those photos. Take them again in good light, with the whole ${DOCUMENT_NAME} in view. ${SAFE}`);
const codesUsed = () => refuse("RATE_LIMITED", `Too many codes were sent. Wait a few minutes and try again. ${SAFE}`);
// A document refusal is honest: its keys are the bank account's, the same whoever holds it. Neither names a count.
const documentWait = () => refuse("RATE_LIMITED", `Wait a minute before you try again. ${SAFE}`);
const documentsUsed = () => refuse("RATE_LIMITED", `You've sent photos too many times today. Try again tomorrow. ${SAFE}`);
const sendFailed = () => refuse("PROVIDER_UNAVAILABLE", `We couldn't send the code. Try again shortly. ${SAFE}`);
const codeInvalid = () => refuse("CODE_INVALID", "That code isn't right. Check it, or ask for a new one.");
const codeExpired = () => refuse("CODE_EXPIRED", "That code has expired. Ask for a new one.");

/** Bound to the attempt and the contact, so a code sent for one recovery or contact confirms no other. */
const recoveryCodeHmac = (pepper: string, attemptId: string, c: ContactRef, code: string): string =>
  createHmac("sha256", pepper).update(`recovery:${attemptId}:${c.kind}:${c.value}:${code}`).digest("hex");

type Gate<T> = { stop: Outcome<T> };
const stop = <T>(o: Outcome<T>): Gate<T> => ({ stop: o });
const isStop = <T, U>(g: Gate<T> | U): g is Gate<T> => typeof g === "object" && g !== null && "stop" in g;

/**
 * Who the comparisons run against: the attempt's user or, with none, the attempt itself (an id no user has: every
 * comparison `none`). The same queries run for every attempt, so a try's work never depends on whether the bank
 * account belongs to a Settle user.
 */
const subjectOf = (a: RecoveryAttempt): string => a.userId ?? a.id;
/**
 * Every recovery limit is keyed on the step-1 bank account (`bankKey`, its bank code and blind index), the same for
 * an attempt that resolved a user and one that did not; the user's own Tier 2/3 counters are never read here. An
 * attempt past `bank` always has its key; the attempt id only stands in for one that somehow has none.
 */
const bankBucket = (prefix: BankLimit, a: RecoveryAttempt): string => (a.bankKey !== null ? `${prefix}:bank:${a.bankKey}` : `${prefix}:attempt:${a.id}`);
/** The limits keyed on the step-1 bank account: the daily try cap, the call budget, the minute guard, the document cap and guard. */
const BANK_LIMITS = ["recovery:tries", "recovery:calls", "recovery:lookup", "recovery:documents", "recovery:document"] as const;
type BankLimit = (typeof BANK_LIMITS)[number];
/** Every rate bucket recovery keeps for one bank account key (`bankKey`): what `ops recovery:reset-bank` clears. */
export const recoveryBankBuckets = (bankKey: string): string[] => BANK_LIMITS.map((p) => `${p}:bank:${bankKey}`);
type Bucket = { bucket: string; limit: number; windowMs: number };

/**
 * Starts an attempt at the internal step `bank` (never answered: the client shows the bank form next) and
 * answers its token, which the route puts in the `settle_recovery` cookie; only its SHA-256 is stored. It lasts
 * `recoveryAttemptSeconds`, until `expiresAt` (the cookie's lifetime). RECOVERY_OFF unless `recoveryEnabled` and
 * a not-me secret is configured. The per-IP limit is the route's (pre-flight C19). `photo` says whether the photo
 * route is offered (`recoveryPhotoOffered`), so the page offers it only then.
 */
export async function startRecovery(deps: RecoveryDeps): Promise<Outcome<{ token: string; expiresAt: Date; photo: boolean }>> {
  const now = deps.clock.now();
  const token = Buffer.from(deps.random.bytes(32)).toString("base64url");
  const id = newId();
  const expiresAt = await deps.uow.run(async (r) => {
    if (!(await recoveryOn(r, now, deps.notMeTokenSecret))) return null;
    const seconds = (await r.config.effective("risk_settings", now)).value.recoveryAttemptSeconds;
    const until = new Date(now.getTime() + seconds * 1000);
    await r.recovery.insertAttempt({ id, tokenSha256: sha256Hex(token), expiresAt: until, createdAt: now });
    return until;
  });
  if (!expiresAt) return recoveryOff();
  deps.log.info("recovery.start", { attemptId: id });
  return ok({ token, expiresAt, photo: recoveryPhotoOffered(deps.kyc) });
}

/** The live attempt (not expired, not dead), unlocked, with recovery still on. */
async function liveAttempt(deps: Pick<RecoveryDeps, "uow" | "clock" | "notMeTokenSecret">, token: string): Promise<Outcome<never> | RecoveryAttempt> {
  const now = deps.clock.now();
  return deps.uow.run(async (r) => {
    if (!(await recoveryOn(r, now, deps.notMeTokenSecret))) return recoveryOff();
    return (await r.recovery.attemptByToken(sha256Hex(token), now)) ?? recoveryExpired();
  });
}
const isAttempt = (x: Outcome<never> | RecoveryAttempt): x is RecoveryAttempt => !("kind" in x);

/**
 * Where a live attempt stands, for a page reload: `{ step }` as the step routes answer it, or no step at the internal
 * `bank` step (as start answers: the bank form), with `photo` as start answers it. RECOVERY_EXPIRED for an ended,
 * dead or unknown attempt and RECOVERY_OFF, as every step. Read-only, and nothing about the account.
 */
export async function recoveryStatus(deps: Pick<RecoveryDeps, "uow" | "clock" | "notMeTokenSecret" | "kyc">, token: string): Promise<Outcome<{ step?: RecoveryStep; photo: boolean }>> {
  const a = await liveAttempt(deps, token);
  if (!isAttempt(a)) return a;
  const photo = recoveryPhotoOffered(deps.kyc);
  return ok(a.step === "bank" ? { photo } : { step: a.step, photo });
}

/**
 * Step 1: the bank account. It is resolved with the bank directory (an account no bank knows is
 * BANK_ACCOUNT_UNRESOLVED: that says nothing about Settle). The attempt then resolves the account's owner only if
 * exactly one user holds that account and holds it verified; anything else leaves the user null, silently. Either
 * way the answer is `{ step: "identity" }`, so nothing tells whether the account is on Settle.
 */
export async function recoveryBank(deps: RecoveryDeps, token: string, i: { bankCode: string; accountNumber: string }): Promise<Outcome<{ step: RecoveryStep }>> {
  if (typeof i.bankCode !== "string" || typeof i.accountNumber !== "string" || !/^\d{3,6}$/.test(i.bankCode) || !/^\d{10}$/.test(i.accountNumber)) return badBank();
  const seen = await liveAttempt(deps, token);
  if (!isAttempt(seen)) return seen;
  if (seen.step !== "bank") return wrongStep(seen.step);

  // The resolve is a provider call: outside any transaction.
  let resolved: Awaited<ReturnType<BankDirectory["resolveAccount"]>>;
  try {
    resolved = await deps.banks.resolveAccount({ bankCode: i.bankCode, accountNumber: i.accountNumber });
  } catch {
    resolved = { kind: "unknown", evidence: "threw" };
  }
  if (resolved.kind === "rejected") return bankUnresolved();
  if (resolved.kind === "unknown") return bankUnavailable();

  return deps.uow.run(async (r) => {
    const a = await r.recovery.attemptByTokenForUpdate(sha256Hex(token), deps.clock.now());
    if (!a) return recoveryExpired();
    if (a.step !== "bank") return wrongStep(a.step);
    const owners = await r.recovery.bankAccountOwners(i.bankCode, i.accountNumber);
    const users = new Set(owners.map((o) => o.userId));
    const verified = owners.find((o) => o.verified);
    const resolvedTo = users.size === 1 && verified ? { userId: verified.userId, bankAccountId: verified.bankAccountId } : {};
    await r.recovery.advanceAttempt(a.id, "bank", { step: "identity", bank: { bankCode: i.bankCode, accountNumber: i.accountNumber }, ...resolvedTo });
    deps.log.info("recovery.bank", { attemptId: a.id });
    return ok({ step: "identity" as const });
  });
}

/** One failed try, in the caller's transaction: `identity_tries + 1`, and the third ends the attempt. */
async function failTry(r: Repos, a: RecoveryAttempt, photo: boolean): Promise<Outcome<never>> {
  const tries = a.identityTries + 1;
  const dead = tries >= RECOVERY_IDENTITY_TRIES;
  await r.recovery.advanceAttempt(a.id, "identity", { identityTries: tries, ...(dead ? { step: "dead" as const } : {}) });
  return noMatch(dead, photo);
}

/** The pass: step `contact`, and when it passed (set once). */
async function passTry(r: Repos, a: RecoveryAttempt, at: Date): Promise<Outcome<{ step: RecoveryStep }>> {
  await r.recovery.advanceAttempt(a.id, "identity", { step: "contact", identityPassedAt: at });
  return ok({ step: "contact" });
}

/** One unpaired recovery row of the kind given, for audit, the user null for a null attempt. */
async function recordTry(r: Repos, a: RecoveryAttempt, t: { id: string; kind: IdKind; number: string; status: CheckStatus; at: Date }): Promise<void> {
  await r.compliance.insertCheck({ id: t.id, userId: a.userId, purpose: "recovery", kind: t.kind, number: t.number, providerRef: null, status: t.status, createdAt: t.at, decidedAt: t.at, pairCheckId: null, confirmVerdict: null });
}

/**
 * Step 2: an ID (D6, D11). Nothing about the account shows in the answer: every failure, a refused try included,
 * is RECOVERY_NO_MATCH (the third ends the attempt), and VERIFICATION_UNAVAILABLE never depends on the user.
 *  1. A kind other than `nin` or `bvn`, or a number that is not 11 digits: VALIDATION, before the attempt is read.
 *     A NIN the provider cannot look up at all: VERIFICATION_UNAVAILABLE (`detail.kind` "nin"), with nothing spent.
 *  2. Under the attempt's row lock (two tries at once run one after the other), keyed on the step-1 bank account
 *     for every attempt: the daily try cap (`recovery:tries:bank:{k}`) and, for a NIN, the call budget
 *     (`recovery:calls:bank:{k}`), then the 60 s guard (`recovery:lookup:bank:{k}`). Any refusal is a failed try,
 *     with no row and no call.
 *  3. A BVN try never calls the provider: it passes only when the user holds that BVN (`idNumberMatches`).
 *  4. A NIN try always looks the number up first, for every attempt (pre-flight C8): no answer is
 *     VERIFICATION_UNAVAILABLE with no try spent (the cap and guard events are given back; the call stays
 *     spent). Then a user holding a NIN passes only on that NIN; a user with no stored ID passes when the name
 *     matches the step-1 account; a user holding only a BVN fails.
 *  5. Every answered try writes one unpaired row (purpose `recovery`). A pass moves to `contact` and records
 *     `identity_passed_at`. Recovery never stores or claims a number and never raises a tier.
 */
export async function recoveryIdentity(deps: RecoveryDeps, token: string, i: { kind: string; number: string }): Promise<Outcome<{ step: RecoveryStep }>> {
  if (i.kind !== "nin" && i.kind !== "bvn") return badKind();
  const kind: IdKind = i.kind;
  if (typeof i.number !== "string" || !ELEVEN_DIGITS.test(i.number)) return badNumber(kind);
  const number = i.number;
  const photo = recoveryPhotoOffered(deps.kyc);
  if (kind === "nin" && !deps.kyc.manifest.idKinds.includes("nin")) return notOffered("nin", photo);
  const sha = sha256Hex(token);
  const checkId = newId();

  const gate = await deps.uow.run(async (r): Promise<Gate<{ step: RecoveryStep }> | { attemptId: string; now: Date; refunds: string[] }> => {
    const now = deps.clock.now();
    if (!(await recoveryOn(r, now, deps.notMeTokenSecret))) return stop(recoveryOff());
    const a = await r.recovery.attemptByTokenForUpdate(sha, now);
    if (!a) return stop(recoveryExpired());
    if (a.step !== "identity") return stop(wrongStep(a.step));
    const subject = subjectOf(a);
    // The cap, the call budget (a NIN try makes one call) and the guard, all before any call, all-or-nothing. A
    // refusal is a failed try that answers as a wrong number does.
    const tries: Bucket = { bucket: bankBucket("recovery:tries", a), limit: ID_LOOKUPS_PER_DAY, windowMs: DAY_MS };
    const guard: Bucket = { bucket: bankBucket("recovery:lookup", a), limit: 1, windowMs: LOOKUP_GUARD_MS };
    const calls: Bucket[] = kind === "nin" ? [{ bucket: bankBucket("recovery:calls", a), limit: ID_CALLS_PER_DAY, windowMs: DAY_MS }] : [];
    if (!(await r.identity.consumeRate([tries, ...calls, guard], now))) {
      deps.log.info("recovery.identity", { attemptId: a.id, outcome: "refused" });
      return stop(await failTry(r, a, photo));
    }
    if (kind === "nin") return { attemptId: a.id, now, refunds: [tries.bucket, guard.bucket] };

    // A BVN is only ever compared with the one stored, by blind index: no provider call for anyone (D11, R10).
    const held = await r.compliance.idNumberMatches(subject, "bvn", number);
    const pass = a.userId !== null && held === "match";
    await recordTry(r, a, { id: checkId, kind: "bvn", number, status: pass ? "matched" : "mismatch", at: now });
    deps.log.info("recovery.identity", { attemptId: a.id, checkId, outcome: pass ? "matched" : "mismatch" });
    return stop(pass ? await passTry(r, a, now) : await failTry(r, a, photo));
  });
  if (isStop(gate)) return gate.stop;

  let found: Awaited<ReturnType<KycProvider["lookupId"]>>;
  try {
    found = await deps.kyc.lookupId({ kind: "nin", number });
  } catch {
    // Never the error itself: an adapter's message may carry the number.
    found = { kind: "unknown", evidence: "threw" };
  }
  if (found.kind === "unknown") {
    // No answer: the try is not spent, so its cap and guard events are given back (the call itself stays spent).
    await refund(deps, gate.refunds, gate.now);
    deps.log.warn("recovery.identity", { attemptId: gate.attemptId, outcome: "lookup_unavailable" });
    return unavailable("nin");
  }

  return deps.uow.run(async (r) => {
    const now = deps.clock.now();
    const a = await r.recovery.attemptByTokenForUpdate(sha, now);
    if (!a || a.id !== gate.attemptId) return recoveryExpired();
    if (a.step !== "identity") return wrongStep(a.step);
    const subject = subjectOf(a);
    let status: CheckStatus = "not_found";
    if (found.kind === "ok") {
      const held = await r.compliance.idNumberMatches(subject, "nin", number);
      const stored = await r.compliance.kycStatus(subject);
      const account = (await r.accounts.listBankAccountsPublic(subject)).find((b) => b.id === a.bankAccountId);
      // The name path is only for a user holding no ID at all, against the step-1 account's name (D11).
      const byName = held === "none" && !stored.hasBvn && account !== undefined && namesMatch(found.value.name, account.accountName) === "match";
      status = a.userId !== null && (held === "match" || byName) ? "matched" : "mismatch";
    }
    await recordTry(r, a, { id: checkId, kind: "nin", number, status, at: now });
    deps.log.info("recovery.identity", { attemptId: a.id, checkId, outcome: status });
    return status === "matched" ? passTry(r, a, now) : failTry(r, a, photo);
  });
}

/** Gives back one event recorded at `at` in each bucket, in its own short transaction. */
async function refund(deps: Pick<RecoveryDeps, "uow">, buckets: readonly string[], at: Date): Promise<void> {
  await deps.uow.run(async (r) => {
    for (const b of buckets) await r.identity.refundRate(b, at);
  });
}

/**
 * Step 2, the other route: an ID document and a selfie (D11). The check id is generated first and sent as `ref`
 * (D1); the check is stored `pending` (purpose `recovery`, the user null for a null attempt: the poll rejects it,
 * pre-flight C7) and the attempt moves to `contact`. The poll approves it against the step-1 account's name only.
 *  - Offered only when `recoveryPhotoOffered`: otherwise, once the photos are JPEG or PNG, VERIFICATION_UNAVAILABLE
 *    (`detail.kind` "document"), naming the ID route instead, before the attempt is read or anything is spent.
 *  - The limits are keyed on the step-1 bank account, the same for every attempt: the daily cap
 *    (`recovery:documents:bank:{k}`, RATE_LIMITED "too many times today") first, then the 30 s guard
 *    (`recovery:document:bank:{k}`, RATE_LIMITED "wait a minute"). A refusal submits and stores nothing and the
 *    attempt stays at `identity`.
 *  - No answer from the provider is VERIFICATION_UNAVAILABLE and stores nothing, and both events are given back.
 *    A refusal is a stored `rejected` check and UPLOAD_INVALID: it spends one of the day's submissions (the cap
 *    event stays) and gives the guard back, so the person can retake the photos at once. Either way the attempt
 *    stays at `identity`.
 * The images go to the provider and nowhere else.
 */
export async function recoveryDocument(deps: RecoveryDeps, token: string, i: { front: Uint8Array; back?: Uint8Array; selfie: Uint8Array }): Promise<Outcome<{ step: RecoveryStep }>> {
  if (!isUploadImage(i.front) || !isUploadImage(i.selfie) || (i.back !== undefined && !isUploadImage(i.back))) return uploadInvalid();
  if (!recoveryPhotoOffered(deps.kyc)) return notOffered("document", false);
  const sha = sha256Hex(token);

  const gate = await deps.uow.run(async (r): Promise<Gate<{ step: RecoveryStep }> | { attempt: RecoveryAttempt; now: Date; cap: string; guard: string }> => {
    const now = deps.clock.now();
    if (!(await recoveryOn(r, now, deps.notMeTokenSecret))) return stop(recoveryOff());
    const a = await r.recovery.attemptByTokenForUpdate(sha, now);
    if (!a) return stop(recoveryExpired());
    if (a.step !== "identity") return stop(wrongStep(a.step));
    const cap: Bucket = { bucket: bankBucket("recovery:documents", a), limit: DOCUMENTS_PER_DAY, windowMs: DAY_MS };
    const guard: Bucket = { bucket: bankBucket("recovery:document", a), limit: 1, windowMs: DOCUMENT_GUARD_MS };
    if (!(await r.identity.consumeRate([cap], now))) {
      deps.log.info("recovery.document", { attemptId: a.id, outcome: "capped" });
      return stop(documentsUsed());
    }
    if (!(await r.identity.consumeRate([guard], now))) {
      await r.identity.refundRate(cap.bucket, now);
      deps.log.info("recovery.document", { attemptId: a.id, outcome: "guarded" });
      return stop(documentWait());
    }
    return { attempt: a, now, cap: cap.bucket, guard: guard.bucket };
  });
  if (isStop(gate)) return gate.stop;

  const checkId = newId();
  let sent: Awaited<ReturnType<KycProvider["submitDocument"]>>;
  try {
    sent = await deps.kyc.submitDocument({ ref: checkId, front: i.front, ...(i.back !== undefined ? { back: i.back } : {}), selfie: i.selfie });
  } catch {
    sent = { kind: "unknown", evidence: "threw" };
  }
  // No answer: nothing was spent, so both events are given back. A refusal spent a submission (the cap event
  // stays), but a retake may follow at once (the guard is given back).
  if (sent.kind === "unknown") await refund(deps, [gate.cap, gate.guard], gate.now);
  if (sent.kind === "rejected") await refund(deps, [gate.guard], gate.now);
  if (sent.kind === "unknown") {
    deps.log.warn("recovery.document", { attemptId: gate.attempt.id, checkId, outcome: "submit_unavailable" });
    return unavailable();
  }
  const userId = gate.attempt.userId;
  if (sent.kind === "rejected") {
    const at = deps.clock.now();
    await deps.uow.run((r) =>
      r.compliance.insertCheck({ id: checkId, userId, purpose: "recovery", kind: "document", number: null, providerRef: null, status: "rejected", createdAt: at, decidedAt: at, pairCheckId: null, confirmVerdict: null }),
    );
    deps.log.info("recovery.document", { attemptId: gate.attempt.id, checkId, outcome: "rejected" });
    return unreadable();
  }
  const providerRef = sent.value.providerRef;
  return deps.uow.run(async (r) => {
    const now = deps.clock.now();
    await r.compliance.insertCheck({ id: checkId, userId, purpose: "recovery", kind: "document", number: null, providerRef, status: "pending", createdAt: now, decidedAt: null, pairCheckId: null, confirmVerdict: null });
    // Linked while no other check is: a parallel submission on this attempt may have moved it on meanwhile. An
    // unlinked check has no attempt, so the poll rejects it.
    const a = await r.recovery.attemptByTokenForUpdate(sha, now);
    if (!a || a.id !== gate.attempt.id) return recoveryExpired();
    if (a.documentCheckId !== null || !["identity", "contact", "verify"].includes(a.step)) return wrongStep(a.step);
    await r.recovery.advanceAttempt(a.id, a.step, { documentCheckId: checkId, ...(a.step === "identity" ? { step: "contact" as const } : {}) });
    deps.log.info("recovery.document", { attemptId: a.id, checkId, outcome: "pending" });
    return ok({ step: "contact" as const });
  });
}

/** A new contact may be set at `contact`, or replaced at `verify` before its code is entered. */
const contactOpen = (a: RecoveryAttempt): boolean => a.step === "contact" || a.step === "verify";

/**
 * Step 3: the new contact (an email or an E.164 phone). Every call first takes the code buckets (at most 3 codes
 * per contact and per attempt in 15 minutes: RATE_LIMITED), so no contact can be probed more often than a code
 * could be sent. Before identity is proved (a document still being checked) nothing about who holds the contact
 * is looked at: every contact is answered alike (O3). Once proved, a contact another user holds is CONTACT_IN_USE
 * (worded "This email or phone can't be used. Try another."), with the buckets kept spent; it is checked in its
 * own transaction (`findUserIdByContact` holds the found user's row FOR SHARE until it ends). Verify and the
 * completion check again. Then a 6-digit code goes to the contact (10 minutes, 3 tries) and the attempt moves to
 * `verify`. The answer never echoes the contact (pre-flight C18).
 */
export async function recoveryContact(deps: RecoveryDeps, token: string, c: Contact): Promise<Outcome<{ step: RecoveryStep }>> {
  const n = normalizeContact(c);
  if (n.kind !== "ok") return n;
  const contact = n.value;
  const seen = await liveAttempt(deps, token);
  if (!isAttempt(seen)) return seen;
  if (!contactOpen(seen)) return wrongStep(seen.step);
  const code = deps.random.digits(6);
  const now = deps.clock.now();
  const contactBucket = `code:contact:${contact.kind}:${contact.value}`;
  const taken = await deps.uow.run(async (r): Promise<Gate<{ step: RecoveryStep }> | { proved: boolean }> => {
    const a = await r.recovery.attemptByTokenForUpdate(sha256Hex(token), now);
    if (!a || a.id !== seen.id) return stop(recoveryExpired());
    if (!contactOpen(a)) return stop(wrongStep(a.step));
    const within = await r.identity.consumeRate(
      [
        { bucket: contactBucket, limit: 3, windowMs: 15 * MIN },
        { bucket: `recovery:code:${a.id}`, limit: 3, windowMs: 15 * MIN },
      ],
      now,
    );
    if (!within) return stop(codesUsed());
    return { proved: await identityProved(r, a) };
  });
  if (isStop(taken)) return taken.stop;
  if (taken.proved) {
    // Proved: whether the contact is taken may be answered. The buckets stay spent either way.
    const holder = await deps.uow.run((r) => r.identity.findUserIdByContact(contact));
    if (holder !== null && holder !== seen.userId) {
      deps.log.info("recovery.contact", { attemptId: seen.id, outcome: "contact_in_use" });
      return contactInUse();
    }
  }

  const issued = await deps.uow.run(async (r): Promise<Gate<{ step: RecoveryStep }> | { attemptId: string; codeHmac: string }> => {
    const a = await r.recovery.attemptByTokenForUpdate(sha256Hex(token), now);
    if (!a || a.id !== seen.id) return stop(recoveryExpired());
    if (!contactOpen(a)) return stop(wrongStep(a.step));
    const codeHmac = recoveryCodeHmac(deps.pepper, a.id, contact, code);
    await r.recovery.advanceAttempt(a.id, a.step, { step: "verify", newContact: contact, codeHmac, codeExpiresAt: new Date(now.getTime() + CODE_TTL_MS), codeAttempts: 0 });
    return { attemptId: a.id, codeHmac };
  });
  if (isStop(issued)) return issued.stop;

  const sent = await deps.notifier.send({ channel: contact.kind === "email" ? "email" : "sms", to: contact.value, template: "sign_in_code", data: { code } });
  if (sent.kind === "ok") {
    deps.log.info("recovery.contact", { attemptId: issued.attemptId, outcome: "code_sent" });
    return ok({ step: "verify" });
  }
  // A code nobody received must not stay usable, and the contact's bucket is given back (as for sign-in codes).
  await deps.uow.run(async (r) => {
    const a = await r.recovery.attemptByTokenForUpdate(sha256Hex(token), deps.clock.now());
    if (a?.step === "verify" && a.codeHmac === issued.codeHmac) await r.recovery.advanceAttempt(a.id, "verify", { codeHmac: null, codeExpiresAt: null });
    await r.identity.refundRate(contactBucket, now);
  });
  deps.log.warn("recovery.contact", { attemptId: issued.attemptId, outcome: "send_failed" });
  return sendFailed();
}

/**
 * Step 4: the code sent to the new contact. A wrong code spends one of its 3 tries, counted under the attempt's
 * row lock. The right one is consumed, and then:
 *  - identity proved (`identity_passed_at`, or the document check already `approved`): the contact is checked
 *    once more in its own transaction (another user holding it now is CONTACT_IN_USE and the attempt goes back to
 *    `contact`), then the recovery completes straight from `verify` (`finishRecovery`), so no sweep can take it
 *    first, and answers `{ step: "done", session }`, the session for the route's cookie (pre-flight C6, C24);
 *  - otherwise (a document still with the provider or a person, or none at all): the attempt moves to
 *    `awaiting_review` and answers it, and the worker completes it once the document is approved.
 */
export async function recoveryVerify(deps: RecoveryDeps, token: string, i: { code: string; userAgent: string; device?: string | undefined }): Promise<Outcome<{ step: RecoveryStep; session?: string }>> {
  const code = typeof i.code === "string" ? i.code.trim() : "";
  if (!CODE_RE.test(code)) return codeInvalid();
  const checked = await deps.uow.run(async (r): Promise<Gate<{ step: RecoveryStep }> | { attemptId: string; userId: string | null; contact: ContactRef }> => {
    const now = deps.clock.now();
    if (!(await recoveryOn(r, now, deps.notMeTokenSecret))) return stop(recoveryOff());
    const a = await r.recovery.attemptByTokenForUpdate(sha256Hex(token), now);
    if (!a) return stop(recoveryExpired());
    if (a.step !== "verify") return stop(wrongStep(a.step));
    // No live code (its send failed, or a race cleared it): the person needs a new one, so say so.
    if (a.codeHmac === null || a.codeExpiresAt === null || a.newContact === null) return stop(codeExpired());
    if (a.codeAttempts >= RECOVERY_CODE_TRIES) return stop(codeInvalid());
    if (a.codeExpiresAt.getTime() <= now.getTime()) return stop(codeExpired());
    if (!hexEqual(a.codeHmac, recoveryCodeHmac(deps.pepper, a.id, a.newContact, code))) {
      // Returned, not thrown: the spent try commits.
      await r.recovery.advanceAttempt(a.id, "verify", { codeAttempts: a.codeAttempts + 1 });
      return stop(codeInvalid());
    }
    if (!(await identityProved(r, a))) {
      await r.recovery.advanceAttempt(a.id, "verify", { step: "awaiting_review", codeHmac: null, codeExpiresAt: null });
      deps.log.info("recovery.verify", { attemptId: a.id, outcome: "awaiting_review" });
      return stop(ok({ step: "awaiting_review" as const }));
    }
    // The code is consumed and the attempt stays at `verify`, which only this call completes from.
    await r.recovery.advanceAttempt(a.id, "verify", { codeHmac: null, codeExpiresAt: null });
    return { attemptId: a.id, userId: a.userId, contact: a.newContact };
  });
  if (isStop(checked)) return checked.stop;
  // Identity is proved, so whether the contact is taken may be answered. Its own transaction (the FOR SHARE note).
  const holder = await deps.uow.run((r) => r.identity.findUserIdByContact(checked.contact));
  if (holder !== null && holder !== checked.userId) {
    await deps.uow.run((r) => r.recovery.advanceAttempt(checked.attemptId, "verify", { step: "contact", newContact: null, codeHmac: null, codeExpiresAt: null, codeAttempts: 0 }));
    deps.log.info("recovery.verify", { attemptId: checked.attemptId, outcome: "contact_in_use" });
    return contactInUse();
  }
  deps.log.info("recovery.verify", { attemptId: checked.attemptId, outcome: "complete" });
  return finishRecovery(deps, checked.attemptId, { fromSteps: ["verify"], expectContact: checked.contact, session: { random: deps.random, userAgent: i.userAgent, device: i.device } });
}

/** Settings > Recovery "They're all still mine": records when the signed-in person confirmed their contacts. */
export async function recoveryCheckup(deps: Pick<RecoveryDeps, "uow" | "clock">, userId: string): Promise<Outcome<{ checkedAt: Date }>> {
  const at = deps.clock.now();
  await deps.uow.run((r) => r.accounts.setRecoveryChecked(userId, at));
  return ok({ checkedAt: at });
}

