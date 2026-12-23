import { createFakeKyc, createFakeNotifier, createFakeScreening, FixedClock, memoryStore, type FakeKyc, type FakeNotifier } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { newId, ok, type Outcome } from "@settle/contracts";
import type { BankDirectory, Logger } from "@settle/ports";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { pollDocuments, settleCheck } from "../compliance/documentPoll.js";
import { notMeToken } from "../compliance/notices.js";
import { recoveryBank, recoveryContact, recoveryDocument, recoveryIdentity, recoveryVerify, startRecovery, type RecoveryDeps } from "./attempt.js";
import { issueSession, openSession } from "../identity/issue.js";
import { resolveSession } from "../identity/sessions.js";
import { completeAwaitingRecoveries, completeRecovery, RECOVERY_AWAITING_MAX_MS, RECOVERY_SWEEP_BATCH, RECOVERY_SWEEP_RETRY_MS } from "./complete.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const BOB = "0192f0a0-0000-7000-8000-0000000000b2";
const NOW = new Date("2026-12-08T10:00:00Z");
const BVN = "22345678901";
const ADA_NAME = { first: "Ada", middle: "Chioma", last: "Okafor" };
const ADA_BANK = { bankCode: "058", accountNumber: "0123456789" };
const SECRET = "not-me-token-secret-0123456789abcdef";
const NEW_PHONE = { kind: "phone" as const, value: "+2348099999999" };
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: true, tier2Enabled: true, tier3Enabled: true, recoveryEnabled: true, tier2RequiresBvn: true };
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00]);

let clock: FixedClock;
let kyc: FakeKyc;
let notifier: FakeNotifier;

async function config(kind: string, version: number, value: unknown) {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${t.owner.json(value as never)}, '1970-01-01', 'seed', 'test')`;
}

beforeEach(async () => {
  clock = new FixedClock(NOW);
  kyc = createFakeKyc({ store: memoryStore() });
  notifier = createFakeNotifier();
  await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada', 'ready', 2), (${BOB}, 'bob', 'Bob', 'ready', 1)`;
  await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA}), ('email', 'bob@example.com', ${BOB})`;
  await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, ...ADA_BANK, accountName: "OKAFOR ADA CHIOMA", verified: true, now: NOW }));
  await config("limit_tiers", 1, LIMITS);
  await config("feature_flags", 1, FLAGS);
  await config("risk_settings", 1, RISK);
  await t.uow.run(async (r) => {
    await r.compliance.claimVerifiedId("bvn", BVN, ADA, NOW);
    await r.compliance.setIdNumber(ADA, "bvn", BVN, NOW);
  });
});

const banks: BankDirectory = { banks: async () => ok([]), resolveAccount: async () => ok({ accountName: "SOMEONE" }) };
const logs: Array<{ event: string } & Record<string, unknown>> = [];
const log: Logger = {
  info: (event, fields) => void logs.push({ event, ...fields }),
  warn: (event, fields) => void logs.push({ event, ...fields }),
  error: (event, fields) => void logs.push({ event, ...fields }),
  child: () => log,
};
const deps = (over: Partial<RecoveryDeps> = {}): RecoveryDeps => ({
  uow: t.uow,
  clock,
  random: { bytes: (n) => new Uint8Array(randomBytes(n)), digits: (n) => Array.from({ length: n }, () => String(randomInt(10))).join("") },
  notifier,
  pepper: "test-pepper",
  banks,
  kyc,
  log,
  notMeTokenSecret: SECRET,
  ...over,
});
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const codeOf = (o: Outcome<unknown>) => (o.kind === "rejected" ? o.code : o.kind);
const attemptOf = async (token: string) =>
  (await t.owner<{ id: string; step: string; document_check_id: string | null; identity_passed_at: Date | null }[]>`
    select id, step, document_check_id, identity_passed_at from recovery_attempts where token_sha256 = ${sha(token)}`)[0];
/** The sweep's read now, with the seeded not-me TTL and the 7-day bound. */
const sweepAt = () => ({ now: clock.now(), notMeTtlSeconds: RISK.notMeTokenTtlSeconds, maxAgeMs: RECOVERY_AWAITING_MAX_MS });
const changes = () => t.owner<{ id: string; attempt_id: string }[]>`select id, attempt_id from contact_changes`;
const contacts = (userId = ADA) => t.owner<{ kind: string; value: string }[]>`select kind, value from contacts where user_id = ${userId} order by kind`;

async function at(step: "identity" | "contact"): Promise<{ token: string; id: string }> {
  const s = await startRecovery(deps());
  if (s.kind !== "ok") throw new Error("no start");
  const token = s.value.token;
  await recoveryBank(deps(), token, ADA_BANK);
  if (step === "contact") expect(await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN })).toEqual(ok({ step: "contact" }));
  const a = await attemptOf(token);
  if (!a) throw new Error("no attempt");
  return { token, id: a.id };
}
async function sendCode(token: string, contact = NEW_PHONE) {
  expect(await recoveryContact(deps(), token, contact)).toEqual(ok({ step: "verify" }));
  const code = await notifier.lastCode(contact.value);
  if (!code) throw new Error("no code");
  return code;
}
/** A document recovery waiting at awaiting_review with its pending check. */
async function awaitingDocument(): Promise<{ token: string; id: string; checkId: string }> {
  const a = await at("identity");
  expect(await recoveryDocument(deps(), a.token, { front: JPEG, selfie: JPEG })).toEqual(ok({ step: "contact" }));
  const code = await sendCode(a.token);
  expect(await recoveryVerify(deps(), a.token, { code, userAgent: "x" })).toEqual(ok({ step: "awaiting_review" }));
  const checkId = (await attemptOf(a.token))?.document_check_id;
  if (!checkId) throw new Error("no check");
  return { ...a, checkId };
}
const pollDeps = (complete: (id: string) => Promise<unknown> = (id) => completeRecovery(deps(), id)) => ({
  uow: t.uow,
  clock,
  log,
  kyc,
  screening: createFakeScreening({ store: memoryStore() }),
  completeRecovery: complete,
});

describe("completeRecovery", () => {
  it("a document recovery waits for approval, then completes from the worker", async () => {
    const a = await awaitingDocument();
    // Still pending: the poll changes nothing.
    expect(await pollDocuments(pollDeps())).toBe(true);
    expect((await attemptOf(a.token))?.step).toBe("awaiting_review");
    await kyc.setDocumentResult(`doc_${a.checkId}`, "approved", ADA_NAME);
    clock.advance(60_000);
    expect(await pollDocuments(pollDeps())).toBe(true);
    // The approved check sets identity_passed_at too, and the attempt completes.
    expect(await attemptOf(a.token)).toMatchObject({ step: "done", identity_passed_at: new Date(NOW.getTime() + 60_000) });
    expect(await contacts()).toEqual([{ kind: "email", value: "ada@example.com" }, { kind: "phone", value: NEW_PHONE.value }]);
    const [user] = await t.owner<{ money_out_locked_until: Date }[]>`select money_out_locked_until from users where id = ${ADA}`;
    expect(user?.money_out_locked_until).toEqual(new Date(NOW.getTime() + 60_000 + 86_400_000));
    expect(await changes()).toEqual([{ id: expect.any(String), attempt_id: a.id }]);
  });

  it("after a recovery, another browser's next sign-in is announced and the recovering one's is not", async () => {
    const signIn = (device: string) => t.uow.run(async (r) => (await openSession(r, deps().random, { userId: ADA, userAgent: "x", now: clock.now(), device })).seen);
    await signIn("old-phone");
    await signIn("laptop");
    const a = await at("contact");
    const code = await sendCode(a.token);
    // The browser that recovers is one the person had used before: it is recorded again, after the others are forgotten.
    expect((await recoveryVerify(deps(), a.token, { code, userAgent: "x", device: "laptop" })).kind).toBe("ok");
    expect((await attemptOf(a.token))?.step).toBe("done");
    expect(await signIn("laptop")).toBe("known");
    expect(await signIn("old-phone")).toBe("new");
  });

  it("completeRecovery on an attempt at contact changes nothing", async () => {
    const a = await at("contact");
    expect(await completeRecovery(deps(), a.id)).toEqual(ok({ step: "contact" }));
    expect((await attemptOf(a.token))?.step).toBe("contact");
    expect(await changes()).toEqual([]);
    expect(await contacts()).toEqual([{ kind: "email", value: "ada@example.com" }]);
    // At verify, with a code not yet entered: nothing either.
    await sendCode(a.token);
    expect(await completeRecovery(deps(), a.id)).toEqual(ok({ step: "verify" }));
    expect(await changes()).toEqual([]);
  });

  it("a pending document never completes, whoever calls", async () => {
    const a = await awaitingDocument();
    expect(await completeRecovery(deps(), a.id)).toEqual(ok({ step: "awaiting_review" }));
    expect(await changes()).toEqual([]);
  });

  it("completeRecovery twice makes one contact change", async () => {
    const a = await awaitingDocument();
    await t.uow.run((r) => r.compliance.decideCheck(a.checkId, "approved", NOW));
    const [x, y] = await Promise.all([completeRecovery(deps(), a.id), completeRecovery(deps(), a.id)]);
    expect([x, y]).toEqual([ok({ step: "done" }), ok({ step: "done" })]);
    expect(await completeRecovery(deps(), a.id)).toEqual(ok({ step: "done" }));
    expect(await changes()).toHaveLength(1);
    expect(await t.owner`select 1 from outbox where key like 'recovery_complete:%'`).toHaveLength(1);
  });

  it("the contact change stores the new contact sealed and the token's hash", async () => {
    const a = await awaitingDocument();
    await t.uow.run((r) => r.compliance.decideCheck(a.checkId, "approved", NOW));
    expect(await completeRecovery(deps(), a.id)).toEqual(ok({ step: "done" }));
    const [row] = await t.owner<{ id: string; new_contact_sealed: string; new_contact_bidx: string; old_contacts_sealed: string; not_me_token_sha256: string }[]>`
      select id, new_contact_sealed, new_contact_bidx, old_contacts_sealed, not_me_token_sha256 from contact_changes`;
    if (!row) throw new Error("no change");
    expect(row.new_contact_sealed).not.toContain(NEW_PHONE.value);
    expect(row.new_contact_bidx).not.toContain(NEW_PHONE.value);
    expect(row.old_contacts_sealed).not.toContain("ada@example.com");
    expect(row.not_me_token_sha256).toBe(sha(notMeToken(SECRET, row.id)));
    expect((await t.uow.run((r) => r.recovery.contactChangeById(row.id)))?.newContact).toEqual(NEW_PHONE);
  });

  it("without the not-me secret, or with recovery switched off, nothing completes", async () => {
    const a = await awaitingDocument();
    await t.uow.run((r) => r.compliance.decideCheck(a.checkId, "approved", NOW));
    expect(codeOf(await completeRecovery(deps({ notMeTokenSecret: undefined }), a.id))).toBe("RECOVERY_OFF");
    await config("feature_flags", 2, { ...FLAGS, recoveryEnabled: false });
    expect(codeOf(await completeRecovery(deps(), a.id))).toBe("RECOVERY_OFF");
    expect((await attemptOf(a.token))?.step).toBe("awaiting_review");
    expect(await changes()).toEqual([]);
  });

  it("a contact taken by another user meanwhile is CONTACT_IN_USE, and the attempt goes back to contact", async () => {
    const a = await awaitingDocument();
    await t.uow.run((r) => r.compliance.decideCheck(a.checkId, "approved", NOW));
    await t.owner`insert into contacts (kind, value, user_id) values ('phone', ${NEW_PHONE.value}, ${BOB})`;
    expect(await completeRecovery(deps(), a.id)).toEqual({ kind: "rejected", code: "CONTACT_IN_USE", message: "This email or phone can't be used. Try another." });
    expect((await attemptOf(a.token))?.step).toBe("contact");
    expect(await changes()).toEqual([]);
    expect(await contacts()).toEqual([{ kind: "email", value: "ada@example.com" }]);
    const [user] = await t.owner<{ money_out_locked_until: Date | null }[]>`select money_out_locked_until from users where id = ${ADA}`;
    expect(user?.money_out_locked_until).toBeNull();
  });

  it("a document recovery completes 2 hours after it started, long past the cookie", async () => {
    const a = await awaitingDocument();
    clock.advance(2 * 3_600_000);
    await kyc.setDocumentResult(`doc_${a.checkId}`, "approved", ADA_NAME);
    expect(await pollDocuments(pollDeps())).toBe(true);
    expect((await t.owner<{ step: string }[]>`select step from recovery_attempts where id = ${a.id}`)[0]?.step).toBe("done");
    expect(await contacts()).toEqual([{ kind: "email", value: "ada@example.com" }, { kind: "phone", value: NEW_PHONE.value }]);
  });

  it("an attempt that already has its change is moved to done, logged, and nothing else changes", async () => {
    const a = await awaitingDocument();
    await t.uow.run((r) => r.compliance.decideCheck(a.checkId, "approved", NOW));
    const old = await t.uow.run((r) => issueSession(r, deps().random, { userId: ADA, userAgent: "old", now: NOW }));
    const existing = await t.uow.run(async (r) => {
      const id = crypto.randomUUID();
      await r.recovery.insertContactChange({ id, userId: ADA, attemptId: a.id, oldContacts: [{ kind: "email", value: "ada@example.com" }], newContact: NEW_PHONE, notMeTokenSha256: sha(notMeToken(SECRET, id)), notMeExpiresAt: NOW, holdUntil: NOW, createdAt: NOW });
      return id;
    });
    logs.length = 0;
    expect(await completeRecovery(deps(), a.id)).toEqual(ok({ step: "done" }));
    expect((await attemptOf(a.token))?.step).toBe("done");
    expect(await changes()).toEqual([{ id: existing, attempt_id: a.id }]);
    expect(await contacts()).toEqual([{ kind: "email", value: "ada@example.com" }]);
    expect(await resolveSession(deps(), old)).toMatchObject({ userId: ADA });
    expect(await t.owner`select 1 from outbox where topic = 'notify.security'`).toEqual([]);
    expect(logs).toContainEqual({ event: "recovery.complete", attemptId: a.id, outcome: "already_changed" });
  });

  it("logs ids only", async () => {
    logs.length = 0;
    const a = await awaitingDocument();
    await t.uow.run((r) => r.compliance.decideCheck(a.checkId, "approved", NOW));
    await completeRecovery(deps(), a.id);
    const text = JSON.stringify(logs);
    expect(logs.some((l) => l.event === "recovery.complete" && l["attemptId"] === a.id)).toBe(true);
    for (const secret of [NEW_PHONE.value, "ada@example.com", a.token, BVN]) expect(text).not.toContain(secret);
  });
});

describe("a person's decision and the sweep", () => {
  it("settleCheck given the completion (the api test route) approves and completes a pending recovery", async () => {
    const a = await awaitingDocument();
    await kyc.setDocumentResult(`doc_${a.checkId}`, "review");
    await pollDocuments(pollDeps());
    const out = await settleCheck({ uow: t.uow, clock, log, completeRecovery: (id) => completeRecovery(deps(), id) }, a.checkId, "approve", { actor: "ops-cli:tester", note: "looked" });
    expect(out).toEqual(ok({ status: "approved" }));
    expect((await attemptOf(a.token))?.step).toBe("done");
  });

  it("a completion that throws after approval is completed by the next sweep, exactly once", async () => {
    const a = await awaitingDocument();
    await kyc.setDocumentResult(`doc_${a.checkId}`, "approved", ADA_NAME);
    let fail = true;
    const flaky = async (id: string) => {
      if (fail) {
        fail = false;
        throw new Error("database went away");
      }
      return completeRecovery(deps(), id);
    };
    // The poll approves the check, and the completion throws (the poll logs it and goes on).
    expect(await pollDocuments(pollDeps(flaky))).toBe(false);
    expect((await attemptOf(a.token))?.step).toBe("awaiting_review");
    expect(await t.owner`select status from identity_checks where id = ${a.checkId}`).toEqual([{ status: "approved" }]);
    // The poll never reads it again; the sweep does.
    expect(await completeAwaitingRecoveries({ uow: t.uow, clock, log, completeRecovery: flaky })).toBe(true);
    expect((await attemptOf(a.token))?.step).toBe("done");
    expect(await completeAwaitingRecoveries({ uow: t.uow, clock, log, completeRecovery: flaky })).toBe(true);
    expect(await changes()).toHaveLength(1);
  });

  it("the sweep logs a failure by attempt id and goes on to the next", async () => {
    logs.length = 0;
    const first = await awaitingDocument();
    clock.advance(61_000);
    const second = await awaitingDocument();
    for (const a of [first, second]) await t.uow.run((r) => r.compliance.decideCheck(a.checkId, "approved", NOW));
    const boom = async (id: string) => {
      if (id === first.id) throw new TypeError(`boom ${NEW_PHONE.value}`);
      return completeRecovery(deps(), id);
    };
    expect(await completeAwaitingRecoveries({ uow: t.uow, clock, log, completeRecovery: boom })).toBe(false);
    expect((await attemptOf(second.token))?.step).toBe("done");
    expect(logs).toContainEqual({ event: "recovery.sweep", attemptId: first.id, outcome: "error", errorName: "TypeError" });
    expect(JSON.stringify(logs)).not.toContain(NEW_PHONE.value);
    expect(RECOVERY_SWEEP_BATCH).toBeGreaterThan(0);
  });

  it("an attempt waiting longer than 7 days is moved to dead by the sweep, logged expired, and never completed", async () => {
    const a = await awaitingDocument();
    await t.uow.run((r) => r.compliance.decideCheck(a.checkId, "approved", NOW));
    expect(RECOVERY_AWAITING_MAX_MS).toBe(7 * 86_400_000);
    clock.advance(RECOVERY_AWAITING_MAX_MS + 1_000);
    logs.length = 0;
    expect(await completeAwaitingRecoveries({ uow: t.uow, clock, log, completeRecovery: (id) => completeRecovery(deps(), id) })).toBe(true);
    expect((await attemptOf(a.token))?.step).toBe("dead");
    expect(logs).toContainEqual({ event: "recovery.sweep", attemptId: a.id, outcome: "expired" });
    expect(await changes()).toEqual([]);
    expect(await contacts()).toEqual([{ kind: "email", value: "ada@example.com" }]);
    // Never listed again.
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(10, sweepAt()))).toEqual([]);
  });
});

describe("the sweep is never starved (M1)", () => {
  const CAROL = "0192f0a0-0000-7000-8000-0000000000c3";
  const sweep = (complete: (id: string) => Promise<Outcome<unknown>> = (id) => completeRecovery(deps(), id)) =>
    completeAwaitingRecoveries({ uow: t.uow, clock, log, completeRecovery: complete });
  /** An attempt of `userId` at awaiting_review, identity proved and its new contact verified, started `ago` ms before now. */
  async function proved(userId: string, ago: number, phone = NEW_PHONE.value): Promise<string> {
    const id = newId();
    const createdAt = new Date(clock.now().getTime() - ago);
    await t.uow.run(async (r) => {
      await r.recovery.insertAttempt({ id, tokenSha256: id.replace(/-/g, "").padEnd(64, "0"), expiresAt: new Date(createdAt.getTime() + 1_800_000), createdAt });
      await r.recovery.advanceAttempt(id, "bank", { userId, step: "awaiting_review", identityPassedAt: createdAt, newContact: { kind: "phone", value: phone } });
    });
    return id;
  }
  /** A change of `userId` made by another attempt, `undone` or live; a live one holds for `holdMs` more. */
  async function change(userId: string, o: { undone: boolean; holdMs?: number }): Promise<void> {
    const id = newId();
    const now = clock.now();
    await t.uow.run(async (r) => {
      await r.recovery.insertContactChange({
        id, userId, attemptId: newId(), oldContacts: [{ kind: "email", value: "old@example.com" }], newContact: { kind: "email", value: `x${id.slice(-6)}@new.example` },
        notMeTokenSha256: `nm-${id}`, notMeExpiresAt: new Date(now.getTime() + 2_592_000_000), holdUntil: new Date(now.getTime() + (o.holdMs ?? -1)), createdAt: new Date(now.getTime() - 3_600_000),
      });
      if (o.undone) await r.recovery.markUndone(id, new Date(now.getTime() - 60_000));
    });
  }

  beforeEach(async () => {
    await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${CAROL}, 'carol', 'Carol', 'ready', 1)`;
    await t.owner`insert into contacts (kind, value, user_id) values ('email', 'carol@example.com', ${CAROL})`;
  });

  it("25 attempts held for a time never fill a pass: a later approved attempt completes on the first pass", async () => {
    // Ada: another attempt's live change still in its 24 h hold. Bob: "It wasn't me" pressed a minute ago.
    await change(ADA, { undone: false, holdMs: 3_600_000 });
    await change(BOB, { undone: true });
    const held: string[] = [];
    for (let i = 0; i < 25; i++) held.push(await proved(i % 2 === 0 ? ADA : BOB, 3_600_000 - i * 1_000));
    // Carol's approved attempt started after all of them.
    const carol = await proved(CAROL, 1_000, "+2348066666666");
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(RECOVERY_SWEEP_BATCH, sweepAt()))).toEqual([carol]);
    expect(await sweep()).toBe(true);
    expect((await t.owner<{ step: string }[]>`select step from recovery_attempts where id = ${carol}`)[0]?.step).toBe("done");
    // The held ones are untouched, still waiting.
    expect(await t.owner`select 1 from recovery_attempts where step = 'awaiting_review' and id in ${t.owner(held)}`).toHaveLength(25);
  });

  it("a held attempt is read again once its hold ends, and past 7 days so the sweep ends it", async () => {
    await change(ADA, { undone: false, holdMs: 3_600_000 });
    const a = await proved(ADA, 0);
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(10, sweepAt()))).toEqual([]);
    clock.advance(3_600_001);
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(10, sweepAt()))).toEqual([a]);
    // After "It wasn't me" (30 days), past the 7-day bound: listed, and the sweep moves it to dead.
    await change(BOB, { undone: true });
    const b = await proved(BOB, 0);
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(10, sweepAt()))).toEqual([a]);
    clock.advance(RECOVERY_AWAITING_MAX_MS + 1_000);
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(10, sweepAt()))).toEqual([a, b]);
    expect(await sweep()).toBe(true);
    expect((await t.owner<{ step: string }[]>`select step from recovery_attempts where id = ${b}`)[0]?.step).toBe("dead");
  });

  it("a released attempt is not held after a press, so it is read", async () => {
    await change(BOB, { undone: true });
    const b = await proved(BOB, 0);
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(10, sweepAt()))).toEqual([]);
    await t.owner`update recovery_attempts set released_at = ${clock.now().toISOString()} where id = ${b}`;
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(10, sweepAt()))).toEqual([b]);
  });

  it("an always-throwing completion holds no slot for good: it is left out for a while and the next attempt completes", async () => {
    const throwing: string[] = [];
    for (let i = 0; i < RECOVERY_SWEEP_BATCH; i++) throwing.push(await proved(ADA, 3_600_000 - i * 1_000));
    const carol = await proved(CAROL, 1_000, "+2348066666666");
    const boom = async (id: string) => {
      if (throwing.includes(id)) throw new Error("always");
      return completeRecovery(deps(), id);
    };
    // The first pass is all throwers, oldest first; each is left out afterwards.
    expect(await sweep(boom)).toBe(false);
    expect((await t.owner<{ step: string }[]>`select step from recovery_attempts where id = ${carol}`)[0]?.step).toBe("awaiting_review");
    expect(await sweep(boom)).toBe(true);
    expect((await t.owner<{ step: string }[]>`select step from recovery_attempts where id = ${carol}`)[0]?.step).toBe("done");
    // The throwers come back after the retry wait.
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(50, sweepAt()))).toEqual([]);
    clock.advance(RECOVERY_SWEEP_RETRY_MS);
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(50, sweepAt()))).toEqual(throwing);
  });
});

describe("a frozen account's recovery is held for ops", () => {
  const sweep = () => completeAwaitingRecoveries({ uow: t.uow, clock, log, completeRecovery: (id) => completeRecovery(deps(), id) });
  const lockedUntil = async () => (await t.owner<{ money_out_locked_until: Date | null }[]>`select money_out_locked_until from users where id = ${ADA}`)[0]?.money_out_locked_until;
  const securityNotices = () => t.owner`select 1 from outbox where topic = 'notify.security'`;
  const freeze = () => t.uow.run((r) => r.accounts.setFrozen(ADA, NOW));
  // Only the owner (ops unfreeze) clears a freeze.
  const unfreeze = () => t.owner`update users set frozen_at = null where id = ${ADA}`;

  it("a recovery that proves identity on a frozen account ends at awaiting_review with nothing changed", async () => {
    await freeze();
    const old = await t.uow.run((r) => issueSession(r, deps().random, { userId: ADA, userAgent: "old", now: NOW }));
    const a = await at("contact");
    const code = await sendCode(a.token);
    logs.length = 0;
    // Identity is already proved here, so the held answer reveals nothing new; no session is issued.
    expect(await recoveryVerify(deps(), a.token, { code, userAgent: "x" })).toEqual(ok({ step: "awaiting_review" }));
    expect((await attemptOf(a.token))?.step).toBe("awaiting_review");
    expect(logs).toContainEqual({ event: "recovery.held_frozen", attemptId: a.id });
    expect(await changes()).toEqual([]);
    expect(await contacts()).toEqual([{ kind: "email", value: "ada@example.com" }]);
    expect(await resolveSession(deps(), old)).toMatchObject({ userId: ADA });
    expect(await lockedUntil()).toBeNull();
    expect(await securityNotices()).toEqual([]);
    // The worker's completion and the sweep hold it too: no error, a clean heartbeat, and (already held) no log.
    logs.length = 0;
    expect(await completeRecovery(deps(), a.id)).toEqual(ok({ step: "awaiting_review" }));
    expect(await sweep()).toBe(true);
    expect(logs).toEqual([]);
    expect((await attemptOf(a.token))?.step).toBe("awaiting_review");
    expect(await changes()).toEqual([]);
  });

  it("once the freeze is cleared and the attempt left in place (ops unfreeze --release-recovery), the sweep completes it", async () => {
    await freeze();
    const a = await at("contact");
    const code = await sendCode(a.token);
    expect(await recoveryVerify(deps(), a.token, { code, userAgent: "x" })).toEqual(ok({ step: "awaiting_review" }));
    expect(await sweep()).toBe(true);
    expect((await attemptOf(a.token))?.step).toBe("awaiting_review");
    await unfreeze();
    clock.advance(3_600_000);
    expect(await sweep()).toBe(true);
    expect((await attemptOf(a.token))?.step).toBe("done");
    expect(await contacts()).toEqual([{ kind: "email", value: "ada@example.com" }, { kind: "phone", value: NEW_PHONE.value }]);
    expect(await changes()).toEqual([{ id: expect.any(String), attempt_id: a.id }]);
  });

  it("an approved document on a frozen account is held, and past 7 days the sweep marks it dead", async () => {
    const a = await awaitingDocument();
    await freeze();
    await kyc.setDocumentResult(`doc_${a.checkId}`, "approved", ADA_NAME);
    clock.advance(60_000);
    expect(await pollDocuments(pollDeps())).toBe(true);
    expect((await attemptOf(a.token))?.step).toBe("awaiting_review");
    expect(await changes()).toEqual([]);
    clock.advance(RECOVERY_AWAITING_MAX_MS);
    logs.length = 0;
    expect(await sweep()).toBe(true);
    expect((await attemptOf(a.token))?.step).toBe("dead");
    expect(logs).toContainEqual({ event: "recovery.sweep", attemptId: a.id, outcome: "expired" });
    expect(await changes()).toEqual([]);
  });

  it("held attempts are swept after the others, so they never crowd out an account that is not frozen", async () => {
    await freeze();
    const held = await at("contact");
    expect(await recoveryVerify(deps(), held.token, { code: await sendCode(held.token), userAgent: "x" })).toEqual(ok({ step: "awaiting_review" }));
    // Bob's document recovery, started later and approved.
    await t.uow.run((r) => r.accounts.insertBankAccount({ userId: BOB, bankCode: "044", accountNumber: "0123456789", accountName: "BOB", verified: true, now: NOW }));
    clock.advance(61_000);
    const s = await startRecovery(deps());
    if (s.kind !== "ok") throw new Error("no start");
    await recoveryBank(deps(), s.value.token, { bankCode: "044", accountNumber: "0123456789" });
    expect(await recoveryDocument(deps(), s.value.token, { front: JPEG, selfie: JPEG })).toEqual(ok({ step: "contact" }));
    const bobPhone = { kind: "phone" as const, value: "+2348077777777" };
    expect(await recoveryVerify(deps(), s.value.token, { code: await sendCode(s.value.token, bobPhone), userAgent: "x" })).toEqual(ok({ step: "awaiting_review" }));
    const bob = await attemptOf(s.value.token);
    if (!bob?.document_check_id) throw new Error("no check");
    await t.uow.run((r) => r.compliance.decideCheck(bob.document_check_id ?? "", "approved", NOW));
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(1, sweepAt()))).toEqual([bob.id]);
    expect(await completeAwaitingRecoveries({ uow: t.uow, clock, log, completeRecovery: (id) => completeRecovery(deps(), id) }, 1)).toBe(true);
    expect((await attemptOf(s.value.token))?.step).toBe("done");
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(1, sweepAt()))).toEqual([held.id]);
  });
});
