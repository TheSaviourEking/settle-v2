import { createFakeKyc, createFakeNotifier, FixedClock, memoryStore, type FakeKyc, type FakeNotifier } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { ok, RecoveryResponse, rejected, unknown, type Outcome } from "@settle/contracts";
import { lagosDayStart } from "@settle/domain";
import type { BankDirectory, ContactRef, KycProvider, Logger, Notifier, UnitOfWork } from "@settle/ports";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { contactChangeNotice, notMeToken } from "../compliance/notices.js";
import { ID_CALLS_PER_DAY, ID_LOOKUPS_PER_DAY } from "../compliance/verifyId.js";
import { resolveSession } from "../identity/sessions.js";
import { issueSession } from "../identity/issue.js";
import { detailOf } from "../payouts/refusal.js";
import { NOTIFY_SECURITY } from "../transfers/withdrawAddresses.js";
import { recoveryBank, recoveryBankBuckets, recoveryCheckup, recoveryContact, recoveryDocument, recoveryIdentity, recoveryStatus, recoveryVerify, startRecovery, type RecoveryDeps } from "./attempt.js";
import { completeAwaitingRecoveries, completeRecovery, RECOVERY_AWAITING_MAX_MS } from "./complete.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const BOB = "0192f0a0-0000-7000-8000-0000000000b2";
const NOW = new Date("2026-12-08T10:00:00Z");
const BVN = "22345678901";
const NIN = "12345678902";
const OTHER_NIN = "12345678903";
const ADA_NAME = { first: "Ada", middle: "Chioma", last: "Okafor" };
/** Ada's verified account, and an account the bank resolves that no Settle user holds. */
const ADA_BANK = { bankCode: "058", accountNumber: "0123456789" };
/** The same number at another bank: Ada's second verified account in the tests that add it. */
const ADA_OTHER_BANK = { bankCode: "044", accountNumber: "0123456789" };
const NOBODY_BANK = { bankCode: "058", accountNumber: "0555555555" };
const SECRET = "not-me-token-secret-0123456789abcdef";
const NEW_EMAIL = { kind: "email" as const, value: "ada@new.example" };
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: true, tier2Enabled: true, tier3Enabled: true, recoveryEnabled: true, tier2RequiresBvn: true };
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00]);

let clock: FixedClock;
let kyc: FakeKyc;
let notifier: FakeNotifier;
let calls: { lookup: number; confirm: number; submit: number };

async function config(kind: string, version: number, value: unknown) {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${t.owner.json(value as never)}, '1970-01-01', 'seed', 'test')`;
}

beforeEach(async () => {
  clock = new FixedClock(NOW);
  kyc = createFakeKyc({ store: memoryStore() });
  notifier = createFakeNotifier();
  calls = { lookup: 0, confirm: 0, submit: 0 };
  await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada', 'ready', 2), (${BOB}, 'bob', 'Bob', 'ready', 1)`;
  await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA}), ('phone', '+2348011111111', ${ADA}), ('email', 'bob@example.com', ${BOB})`;
  await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, ...ADA_BANK, accountName: "OKAFOR ADA CHIOMA", verified: true, now: NOW }));
  await config("limit_tiers", 1, LIMITS);
  await config("feature_flags", 1, FLAGS);
  await config("risk_settings", 1, RISK);
  await kyc.setIdentity("nin", NIN, ADA_NAME);
  await kyc.setIdentity("nin", OTHER_NIN, ADA_NAME);
});

/** Resolves every 10-digit number but these: `0000000000` gets no answer, `1111111111` is no account. */
const banks: BankDirectory = {
  banks: async () => ok([]),
  resolveAccount: async ({ accountNumber }) => {
    if (accountNumber === "0000000000") return unknown("timeout");
    if (accountNumber === "1111111111") return rejected("BANK_ACCOUNT_UNRESOLVED", "no such account");
    return ok({ accountName: "SOMEONE" });
  },
};
const counted = (k: KycProvider): KycProvider => ({
  ...k,
  lookupId: (i) => ((calls.lookup += 1), k.lookupId(i)),
  confirmId: (i) => ((calls.confirm += 1), k.confirmId(i)),
  submitDocument: (i) => ((calls.submit += 1), k.submitDocument(i)),
});
const silent: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => silent };
const deps = (over: Partial<RecoveryDeps> = {}): RecoveryDeps => ({
  uow: t.uow,
  clock,
  random: { bytes: (n) => new Uint8Array(randomBytes(n)), digits: (n) => Array.from({ length: n }, () => String(randomInt(10))).join("") },
  notifier,
  pepper: "test-pepper",
  banks,
  kyc: counted(kyc),
  log: silent,
  notMeTokenSecret: SECRET,
  ...over,
});
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const codeOf = (o: Outcome<unknown>) => (o.kind === "rejected" ? o.code : o.kind);
/** One try in flight per bank account (the 60 s guard): sequential tries in a test wait past it. */
const later = () => clock.advance(61_000);

type Row = { step: string; user_id: string | null; identity_tries: number; identity_passed_at: Date | null; document_check_id: string | null };
const attempt = async (token: string) =>
  (await t.owner<Row[]>`select step, user_id, identity_tries, identity_passed_at, document_check_id from recovery_attempts where token_sha256 = ${sha(token)}`)[0];
const recoveryChecks = () => t.owner<{ kind: string; user_id: string | null; status: string; provider_ref: string | null }[]>`
  select kind, user_id, status, provider_ref from identity_checks where purpose = 'recovery' order by created_at, id`;
const tries = (userId = ADA) => t.uow.run((r) => r.compliance.countChecksSince(userId, "recovery", ["bvn", "nin"], lagosDayStart(clock.now())));
const contacts = (userId = ADA) => t.owner<{ kind: string; value: string }[]>`select kind, value from contacts where user_id = ${userId} order by kind`;
const attemptId = async (token: string) => (await t.owner<{ id: string }[]>`select id from recovery_attempts where token_sha256 = ${sha(token)}`)[0]?.id ?? "";
/** Live (unrefunded) events in the buckets whose name starts with `prefix`. */
const events = async (prefix: string) =>
  Number((await t.owner<{ n: string }[]>`select count(*) as n from rate_events where bucket like ${`${prefix}%`} and refunded_at is null`)[0]?.n);
/** A unit of work that, right after the first transaction through it commits, runs `after` before going on. */
const pausing = (after: () => Promise<void>): UnitOfWork => {
  let fired = false;
  return {
    run: async (fn) => {
      const out = await t.uow.run(fn);
      if (!fired) {
        fired = true;
        await after();
      }
      return out;
    },
  };
};
const failingNotifier: Notifier = { send: async () => unknown("timeout") };
const SAFE_LINE = "Your money is safe.";
/** What a wrong number answers on an attempt's first try. */
const WRONG = rejected("RECOVERY_NO_MATCH", "We couldn't match these details to a Settle account. Check the bank account and number, or use a photo of your ID. Wait a minute before you try again. Your money is safe.");
const tierOf = async (id: string) => (await t.owner<{ tier: number }[]>`select tier from users where id = ${id}`)[0]?.tier;

/** Holds verified numbers, as a past verification left them. */
async function holds(userId: string, ids: { nin?: string; bvn?: string }) {
  await t.uow.run(async (r) => {
    for (const [kind, number] of Object.entries(ids) as Array<["nin" | "bvn", string]>) {
      await r.compliance.claimVerifiedId(kind, number, userId, NOW);
      await r.compliance.setIdNumber(userId, kind, number, NOW);
    }
  });
}

async function start(d = deps()): Promise<string> {
  const s = await startRecovery(d);
  if (s.kind !== "ok") throw new Error(`start: ${codeOf(s)}`);
  return s.value.token;
}
/** An attempt at the identity step, for this bank account. */
async function atIdentity(bank = ADA_BANK, d = deps()): Promise<string> {
  const token = await start(d);
  expect(await recoveryBank(d, token, bank)).toEqual(ok({ step: "identity" }));
  return token;
}
/** Sets the new contact and enters its code. */
async function contactAndVerify(token: string, d = deps(), contact: ContactRef = NEW_EMAIL) {
  expect(await recoveryContact(d, token, contact)).toEqual(ok({ step: "verify" }));
  const code = await notifier.lastCode(contact.value);
  if (!code) throw new Error("no code sent");
  return recoveryVerify(d, token, { code, userAgent: "test-agent" });
}
async function oldSession(userId = ADA): Promise<string> {
  return t.uow.run((r) => issueSession(r, deps().random, { userId, userAgent: "old", now: NOW }));
}

describe("startRecovery", () => {
  it("starts an attempt at the bank step, with no user", async () => {
    const token = await start();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await attempt(token)).toMatchObject({ step: "bank", user_id: null, identity_tries: 0 });
  });

  it("recovery is off without a not-me secret", async () => {
    for (const notMeTokenSecret of [undefined, ""]) {
      expect(codeOf(await startRecovery(deps({ notMeTokenSecret })))).toBe("RECOVERY_OFF");
    }
    await config("feature_flags", 2, { ...FLAGS, recoveryEnabled: false });
    expect(codeOf(await startRecovery(deps()))).toBe("RECOVERY_OFF");
    expect(await t.owner`select 1 from recovery_attempts`).toEqual([]);
  });

  it("an expired attempt is RECOVERY_EXPIRED", async () => {
    const token = await start();
    clock.advance(1_800_000);
    expect(codeOf(await recoveryBank(deps(), token, ADA_BANK))).toBe("RECOVERY_EXPIRED");
    expect(codeOf(await recoveryBank(deps(), "not-a-token", ADA_BANK))).toBe("RECOVERY_EXPIRED");
  });

  it("answers when the attempt ends, for the cookie's lifetime", async () => {
    const s = await startRecovery(deps());
    expect(s.kind === "ok" && s.value.expiresAt).toEqual(new Date(NOW.getTime() + 1_800_000));
  });
});

describe("recoveryStatus", () => {
  it("answers only the step, as the step routes do, and RECOVERY_EXPIRED for an ended or unknown attempt", async () => {
    const token = await start();
    // The internal `bank` step is never named: no step, as start answers (the client shows the bank form).
    expect(await recoveryStatus(deps(), token)).toEqual(ok({ photo: true }));
    await recoveryBank(deps(), token, ADA_BANK);
    expect(await recoveryStatus(deps(), token)).toEqual(ok({ step: "identity", photo: true }));
    expect(codeOf(await recoveryStatus(deps(), "not-a-token"))).toBe("RECOVERY_EXPIRED");
    clock.advance(1_800_000);
    expect(codeOf(await recoveryStatus(deps(), token))).toBe("RECOVERY_EXPIRED");
  });

  it("is RECOVERY_OFF when recovery is switched off", async () => {
    const token = await start();
    expect(codeOf(await recoveryStatus(deps({ notMeTokenSecret: undefined }), token))).toBe("RECOVERY_OFF");
  });
});

describe("recoveryBank", () => {
  it("resolves exactly one verified owner, and always advances to identity", async () => {
    const mine = await atIdentity(ADA_BANK);
    expect(await attempt(mine)).toMatchObject({ step: "identity", user_id: ADA });
    const nobody = await atIdentity(NOBODY_BANK);
    expect(await attempt(nobody)).toMatchObject({ step: "identity", user_id: null });
  });

  it("an unresolvable bank account is BANK_ACCOUNT_UNRESOLVED and the attempt stays at bank", async () => {
    const token = await start();
    expect(codeOf(await recoveryBank(deps(), token, { bankCode: "058", accountNumber: "1111111111" }))).toBe("BANK_ACCOUNT_UNRESOLVED");
    expect(codeOf(await recoveryBank(deps(), token, { bankCode: "058", accountNumber: "0000000000" }))).toBe("PROVIDER_UNAVAILABLE");
    expect(codeOf(await recoveryBank(deps(), token, { bankCode: "058", accountNumber: "12" }))).toBe("VALIDATION");
    expect((await attempt(token))?.step).toBe("bank");
  });

  it("a bank account on two users is no match", async () => {
    await t.uow.run((r) => r.accounts.insertBankAccount({ userId: BOB, ...ADA_BANK, accountName: "OKAFOR ADA", verified: true, now: NOW }));
    await holds(ADA, { bvn: BVN });
    const token = await atIdentity(ADA_BANK);
    expect(await attempt(token)).toMatchObject({ step: "identity", user_id: null });
    expect(codeOf(await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN }))).toBe("RECOVERY_NO_MATCH");
  });

  it("an unverified account resolves no user", async () => {
    await t.uow.run((r) => r.accounts.insertBankAccount({ userId: BOB, ...NOBODY_BANK, accountName: "BOB", verified: false, now: NOW }));
    const token = await atIdentity(NOBODY_BANK);
    expect((await attempt(token))?.user_id).toBeNull();
  });
});

describe("recoveryIdentity", () => {
  it("a full BVN recovery signs in on a new session with a 24 hour hold", async () => {
    await holds(ADA, { bvn: BVN, nin: NIN });
    const old = await oldSession();
    const token = await atIdentity();
    expect(await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN })).toEqual(ok({ step: "contact" }));
    const done = await contactAndVerify(token);
    if (done.kind !== "ok" || done.value.step !== "done" || !done.value.session) throw new Error(`not done: ${JSON.stringify(done)}`);
    // The route answers the step alone (the session goes in a cookie): the contract's shape.
    expect(RecoveryResponse.parse({ step: done.value.step })).toEqual({ step: "done" });
    expect(calls).toEqual({ lookup: 0, confirm: 0, submit: 0 });
    expect(await resolveSession(deps(), done.value.session)).toMatchObject({ userId: ADA });
    expect(await resolveSession(deps(), old)).toBeNull();
    const [user] = await t.owner<{ money_out_locked_until: Date }[]>`select money_out_locked_until from users where id = ${ADA}`;
    expect(user?.money_out_locked_until).toEqual(new Date(NOW.getTime() + 86_400_000));
    expect(await contacts()).toEqual([{ kind: "email", value: NEW_EMAIL.value }, { kind: "phone", value: "+2348011111111" }]);
    expect((await attempt(token))?.step).toBe("done");
  });

  it("a full NIN recovery signs in on a new session with a 24 hour hold", async () => {
    await holds(ADA, { nin: NIN });
    const token = await atIdentity();
    expect(await recoveryIdentity(deps(), token, { kind: "nin", number: NIN })).toEqual(ok({ step: "contact" }));
    const done = await contactAndVerify(token);
    if (done.kind !== "ok" || !done.value.session) throw new Error("not done");
    expect(done.value.step).toBe("done");
    expect(calls.lookup).toBe(1);
    expect(await resolveSession(deps(), done.value.session)).toMatchObject({ userId: ADA });
    const [user] = await t.owner<{ money_out_locked_until: Date }[]>`select money_out_locked_until from users where id = ${ADA}`;
    expect(user?.money_out_locked_until).toEqual(new Date(NOW.getTime() + 86_400_000));
  });

  it("a user with no stored ID passes a NIN on the name of the step-1 account", async () => {
    const token = await atIdentity();
    expect(await recoveryIdentity(deps(), token, { kind: "nin", number: NIN })).toEqual(ok({ step: "contact" }));
    // Another name fails.
    await kyc.setIdentity("nin", OTHER_NIN, { first: "Chidi", middle: null, last: "Eze" });
    const other = await atIdentity();
    later();
    expect(codeOf(await recoveryIdentity(deps(), other, { kind: "nin", number: OTHER_NIN }))).toBe("RECOVERY_NO_MATCH");
  });

  it("a BVN-only tier 2 user recovers with that BVN", async () => {
    await holds(ADA, { bvn: BVN });
    const token = await atIdentity();
    expect(await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN })).toEqual(ok({ step: "contact" }));
    expect(calls).toEqual({ lookup: 0, confirm: 0, submit: 0 });
    expect((await attempt(token))?.identity_passed_at).toEqual(NOW);
  });

  it("a BVN try for a user with no stored BVN fails and makes no call", async () => {
    await holds(ADA, { nin: NIN });
    const token = await atIdentity();
    const mine = await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN });
    expect(codeOf(mine)).toBe("RECOVERY_NO_MATCH");
    expect((await attempt(token))?.identity_tries).toBe(1);
    expect(await tries()).toBe(1);
    // A null user: the same answer, and its row counted too (with no user).
    const nobody = await atIdentity(NOBODY_BANK);
    expect(await recoveryIdentity(deps(), nobody, { kind: "bvn", number: BVN })).toEqual(mine);
    expect((await attempt(nobody))?.identity_tries).toBe(1);
    expect((await recoveryChecks()).map((c) => [c.kind, c.user_id, c.status, c.provider_ref])).toEqual([
      ["bvn", ADA, "mismatch", null],
      ["bvn", null, "mismatch", null],
    ]);
    expect(calls).toEqual({ lookup: 0, confirm: 0, submit: 0 });
  });

  it("a user holding only a BVN who gives a NIN fails the try", async () => {
    await holds(ADA, { bvn: BVN });
    const token = await atIdentity();
    // The NIN's name matches the bank account, but the name path is only for users with no stored ID.
    expect(codeOf(await recoveryIdentity(deps(), token, { kind: "nin", number: NIN }))).toBe("RECOVERY_NO_MATCH");
    expect(calls.lookup).toBe(1);
    expect((await attempt(token))?.identity_tries).toBe(1);
  });

  it("a user with a verified NIN must give the same NIN", async () => {
    await holds(ADA, { nin: NIN });
    const token = await atIdentity();
    // Another real NIN with Ada's name: the lookup runs, but the stored NIN differs.
    expect(codeOf(await recoveryIdentity(deps(), token, { kind: "nin", number: OTHER_NIN }))).toBe("RECOVERY_NO_MATCH");
    later();
    expect(await recoveryIdentity(deps(), token, { kind: "nin", number: NIN })).toEqual(ok({ step: "contact" }));
    expect(calls.lookup).toBe(2);
  });

  it("a NIN try with no kyc vendor is VERIFICATION_UNAVAILABLE for every user and spends no try", async () => {
    const none = createFakeKyc({ store: memoryStore(), idKinds: [] });
    for (const bank of [NOBODY_BANK, ADA_BANK]) {
      const token = await atIdentity(bank);
      const out = await recoveryIdentity(deps({ kyc: counted(none) }), token, { kind: "nin", number: NIN });
      // No retry is promised: the other ways in are named instead, the same for every account (R6).
      expect(out).toMatchObject({ kind: "rejected", message: `We can't check a NIN right now. Use your BVN if you verified one, or a photo of your ID. ${SAFE_LINE}` });
      expect(detailOf(out)).toEqual({ kind: "nin" });
      expect((await attempt(token))?.identity_tries).toBe(0);
    }
    expect(calls.lookup).toBe(0);
    expect(await recoveryChecks()).toEqual([]);
  });

  it("an outage answers VERIFICATION_UNAVAILABLE for a null user too", async () => {
    const answers: Outcome<unknown>[] = [];
    for (const bank of [NOBODY_BANK, ADA_BANK]) {
      const token = await atIdentity(bank);
      answers.push(await recoveryIdentity(deps(), token, { kind: "nin", number: "12345678999" }));
      expect((await attempt(token))?.identity_tries).toBe(0);
    }
    expect(codeOf(answers[0] as Outcome<unknown>)).toBe("VERIFICATION_UNAVAILABLE");
    expect(answers[1]).toEqual(answers[0]);
    expect(calls.lookup).toBe(2);
    expect(await recoveryChecks()).toEqual([]);
    expect(await tries()).toBe(0);
  });

  it("an unknown bank account and a wrong BVN give the same answer", async () => {
    await holds(ADA, { bvn: BVN });
    const nobody = await atIdentity(NOBODY_BANK);
    const a = await recoveryIdentity(deps(), nobody, { kind: "bvn", number: BVN });
    const mine = await atIdentity(ADA_BANK);
    const b = await recoveryIdentity(deps(), mine, { kind: "bvn", number: "22345678909" });
    expect(codeOf(a)).toBe("RECOVERY_NO_MATCH");
    expect(b).toEqual(a);
    // And a NIN not found, a NIN of no user: the same.
    later();
    const c = await recoveryIdentity(deps(), nobody, { kind: "nin", number: NIN });
    const d = await recoveryIdentity(deps(), mine, { kind: "nin", number: "12345678000" });
    expect(c).toEqual(a);
    expect(d).toEqual(a);
    // Both NIN tries were looked up, and both wrote their row.
    expect(calls.lookup).toBe(2);
    expect((await recoveryChecks()).map((x) => [x.kind, x.user_id, x.status])).toEqual([
      ["bvn", null, "mismatch"],
      ["bvn", ADA, "mismatch"],
      ["nin", null, "mismatch"],
      ["nin", ADA, "not_found"],
    ]);
  });

  it("a kind other than nin or bvn is VALIDATION, and so is a number that is not 11 digits", async () => {
    const token = await atIdentity();
    expect(codeOf(await recoveryIdentity(deps(), token, { kind: "passport", number: NIN }))).toBe("VALIDATION");
    expect(codeOf(await recoveryIdentity(deps(), token, { kind: "nin", number: "123" }))).toBe("VALIDATION");
    expect((await attempt(token))?.identity_tries).toBe(0);
  });

  it("three failed identity tries end the attempt", async () => {
    await holds(ADA, { bvn: BVN });
    const token = await atIdentity();
    for (const n of [1, 2]) {
      const out = await recoveryIdentity(deps(), token, { kind: "bvn", number: "22345678909" });
      expect(codeOf(out)).toBe("RECOVERY_NO_MATCH");
      expect(detailOf(out)).toBeUndefined();
      expect((await attempt(token))?.identity_tries).toBe(n);
      later();
    }
    const last = await recoveryIdentity(deps(), token, { kind: "bvn", number: "22345678909" });
    expect(codeOf(last)).toBe("RECOVERY_NO_MATCH");
    expect(detailOf(last)).toEqual({ step: "dead" });
    expect(await attempt(token)).toMatchObject({ step: "dead", identity_tries: 3 });
    later();
    // Even the right number: the attempt is over.
    expect(codeOf(await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN }))).toBe("RECOVERY_EXPIRED");
  });

  it("a second attempt on the same bank account within 60 s is a counted no-match with no lookup, null and real alike", async () => {
    const answers: Outcome<unknown>[] = [];
    for (const bank of [NOBODY_BANK, ADA_BANK]) {
      const first = await atIdentity(bank);
      expect(await recoveryIdentity(deps(), first, { kind: "nin", number: "12345678000" })).toEqual(WRONG);
      const looked = calls.lookup;
      const second = await atIdentity(bank);
      answers.push(await recoveryIdentity(deps(), second, { kind: "nin", number: NIN }));
      expect(calls.lookup).toBe(looked);
      expect((await attempt(second))?.identity_tries).toBe(1);
    }
    expect(answers[0]).toEqual(WRONG);
    expect(answers[1]).toEqual(answers[0]);
    // Only the two first tries wrote a row.
    expect(await recoveryChecks()).toHaveLength(2);
  });

  it("the daily try cap holds across attempts on one bank account: the 4th try is refused with no call, as a wrong number", async () => {
    await holds(ADA, { nin: NIN });
    for (const bank of [NOBODY_BANK, ADA_BANK]) {
      for (let n = 0; n < ID_LOOKUPS_PER_DAY; n++) {
        expect(await recoveryIdentity(deps(), await atIdentity(bank), { kind: "bvn", number: "22345678909" })).toEqual(WRONG);
        later();
      }
      const fourth = await atIdentity(bank);
      const looked = calls.lookup;
      expect(await recoveryIdentity(deps(), fourth, { kind: "nin", number: NIN })).toEqual(WRONG);
      expect(calls.lookup).toBe(looked);
      expect((await attempt(fourth))?.identity_tries).toBe(1);
    }
    expect(await recoveryChecks()).toHaveLength(2 * ID_LOOKUPS_PER_DAY);
    // A day later the bank account may try again.
    clock.advance(86_400_000);
    expect(await recoveryIdentity(deps(), await atIdentity(ADA_BANK), { kind: "nin", number: NIN })).toEqual(ok({ step: "contact" }));
  });

  it("the limits are the bank account's, not the user's: Ada's second account is not held by her first's guard", async () => {
    await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, ...ADA_OTHER_BANK, accountName: "OKAFOR ADA CHIOMA", verified: true, now: NOW }));
    expect(await recoveryIdentity(deps(), await atIdentity(ADA_BANK), { kind: "bvn", number: "22345678909" })).toEqual(WRONG);
    const other = await atIdentity(ADA_OTHER_BANK);
    expect((await attempt(other))?.user_id).toBe(ADA);
    const looked = calls.lookup;
    expect(await recoveryIdentity(deps(), other, { kind: "nin", number: NIN })).toEqual(ok({ step: "contact" }));
    expect(calls.lookup).toBe(looked + 1);
  });

  it("the person's own Tier 2 tries, guard and call budget never touch recovery", async () => {
    await holds(ADA, { nin: NIN });
    await t.uow.run(async (r) => {
      for (let i = 0; i < 3; i++) {
        await r.compliance.insertCheck({ id: crypto.randomUUID(), userId: ADA, purpose: "tier2", kind: "nin", number: NIN, providerRef: null, status: "mismatch", createdAt: NOW, decidedAt: NOW, pairCheckId: null, confirmVerdict: null });
      }
      await r.identity.consumeRate([{ bucket: `kyc:lookup:${ADA}`, limit: 1, windowMs: 60_000 }], NOW);
      for (let i = 0; i < ID_CALLS_PER_DAY; i++) await r.identity.consumeRate([{ bucket: `kyc:calls:${ADA}`, limit: 100, windowMs: 86_400_000 }], NOW);
    });
    const token = await atIdentity();
    expect(await recoveryIdentity(deps(), token, { kind: "nin", number: NIN })).toEqual(ok({ step: "contact" }));
    expect(calls.lookup).toBe(1);
  });

  it("the call budget is the bank account's: spent, a NIN try fails with no row and no call; a BVN try still compares", async () => {
    await holds(ADA, { bvn: BVN });
    for (const bank of [NOBODY_BANK, ADA_BANK]) {
      const token = await atIdentity(bank);
      const key = (await t.owner<{ bank_key: string }[]>`select bank_key from recovery_attempts where token_sha256 = ${sha(token)}`)[0]?.bank_key;
      await t.uow.run(async (r) => {
        for (let i = 0; i < ID_CALLS_PER_DAY; i++) await r.identity.consumeRate([{ bucket: `recovery:calls:bank:${key}`, limit: 100, windowMs: 86_400_000 }], clock.now());
      });
      expect(await recoveryIdentity(deps(), token, { kind: "nin", number: NIN })).toEqual(WRONG);
      expect(calls.lookup).toBe(0);
      expect(await recoveryChecks()).toEqual([]);
    }
    later();
    const bvn = await atIdentity(ADA_BANK);
    expect(await recoveryIdentity(deps(), bvn, { kind: "bvn", number: BVN })).toEqual(ok({ step: "contact" }));
  });

  it("an outage gives the try back: a retry 1 s later reaches the lookup and spends no try", async () => {
    await holds(ADA, { nin: NIN });
    for (const bank of [NOBODY_BANK, ADA_BANK]) {
      const token = await atIdentity(bank);
      expect(codeOf(await recoveryIdentity(deps(), token, { kind: "nin", number: "12345678999" }))).toBe("VERIFICATION_UNAVAILABLE");
      clock.advance(1_000);
      const looked = calls.lookup;
      const retry = await recoveryIdentity(deps(), token, { kind: "nin", number: NIN });
      expect(calls.lookup).toBe(looked + 1);
      expect(retry).toEqual(bank === ADA_BANK ? ok({ step: "contact" }) : WRONG);
      expect((await attempt(token))?.identity_tries).toBe(bank === ADA_BANK ? 0 : 1);
    }
    // The cap and guard events of the two outages were given back; their calls stay spent.
    expect(await events("recovery:tries:")).toBe(2);
    expect(await events("recovery:lookup:")).toBe(2);
    expect(await events("recovery:calls:")).toBe(4);
  });

  it("in an outage a second attempt on a real account and one on an unknown account answer alike (C8)", async () => {
    const answers: Outcome<unknown>[] = [];
    for (const bank of [ADA_BANK, NOBODY_BANK]) {
      expect(codeOf(await recoveryIdentity(deps(), await atIdentity(bank), { kind: "nin", number: "12345678999" }))).toBe("VERIFICATION_UNAVAILABLE");
      const second = await atIdentity(bank);
      answers.push(await recoveryIdentity(deps(), second, { kind: "nin", number: "12345678999" }));
      expect((await attempt(second))?.identity_tries).toBe(0);
    }
    expect(codeOf(answers[0] as Outcome<unknown>)).toBe("VERIFICATION_UNAVAILABLE");
    expect(answers[1]).toEqual(answers[0]);
    expect(calls.lookup).toBe(4);
  });

  it("two concurrent identity tries count two", async () => {
    await holds(ADA, { bvn: BVN });
    const token = await atIdentity();
    const outs = await Promise.all([
      recoveryIdentity(deps(), token, { kind: "bvn", number: "22345678909" }),
      recoveryIdentity(deps(), token, { kind: "bvn", number: "22345678908" }),
    ]);
    expect(outs.map(codeOf)).toEqual(["RECOVERY_NO_MATCH", "RECOVERY_NO_MATCH"]);
    expect((await attempt(token))?.identity_tries).toBe(2);
    expect(await recoveryChecks()).toHaveLength(1);
  });

  it("the identity pass is recorded in identity_passed_at", async () => {
    await holds(ADA, { bvn: BVN });
    const token = await atIdentity();
    clock.advance(5_000);
    await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN });
    expect(await attempt(token)).toMatchObject({ step: "contact", identity_passed_at: new Date(NOW.getTime() + 5_000) });
  });

  it("recovery never raises a tier", async () => {
    await t.owner`update users set tier = 1 where id = ${ADA}`;
    const token = await atIdentity();
    expect(await recoveryIdentity(deps(), token, { kind: "nin", number: NIN })).toEqual(ok({ step: "contact" }));
    const done = await contactAndVerify(token);
    expect(done.kind === "ok" && done.value.step).toBe("done");
    expect(await tierOf(ADA)).toBe(1);
    expect(await t.uow.run((r) => r.compliance.kycStatus(ADA))).toEqual({ hasBvn: false, hasNin: false, hasAddress: false });
    expect(await t.owner`select 1 from verified_ids`).toEqual([]);
  });

  it("a step taken out of order changes nothing", async () => {
    const token = await start();
    expect(codeOf(await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN }))).toBe("CONFLICT");
    expect(detailOf(await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN }))).toBeUndefined();
    await recoveryBank(deps(), token, ADA_BANK);
    const again = await recoveryBank(deps(), token, NOBODY_BANK);
    expect(codeOf(again)).toBe("CONFLICT");
    expect(detailOf(again)).toEqual({ step: "identity" });
    expect((await attempt(token))?.user_id).toBe(ADA);
  });
});

describe("the photo route when the provider reads no name (C1)", () => {
  const nameless = () => createFakeKyc({ store: memoryStore(), documentNames: false });

  it("start and the reload read say the photo route is not offered", async () => {
    const d = deps({ kyc: counted(nameless()) });
    const s = await startRecovery(d);
    expect(s.kind === "ok" && s.value.photo).toBe(false);
    const token = await atIdentity(ADA_BANK, d);
    expect(await recoveryStatus(d, token)).toEqual(ok({ step: "identity", photo: false }));
    const offered = await startRecovery(deps());
    expect(offered.kind === "ok" && offered.value.photo).toBe(true);
  });

  it("refuses a recovery document with the not-offered answer, the same for every account, and submits and spends nothing", async () => {
    const answers: Outcome<unknown>[] = [];
    for (const bank of [NOBODY_BANK, ADA_BANK]) {
      const d = deps({ kyc: counted(nameless()) });
      const token = await atIdentity(bank, d);
      answers.push(await recoveryDocument(d, token, { front: JPEG, selfie: JPEG }));
      expect((await attempt(token))?.step).toBe("identity");
      expect((await attempt(token))?.document_check_id).toBeNull();
    }
    expect(answers[0]).toMatchObject({ kind: "rejected", code: "VERIFICATION_UNAVAILABLE", message: `We can't check a photo of your ID right now. Use your NIN or BVN instead. ${SAFE_LINE}` });
    expect(detailOf(answers[0] as Outcome<unknown>)).toEqual({ kind: "document" });
    expect(answers[1]).toEqual(answers[0]);
    expect(calls.submit).toBe(0);
    expect(await recoveryChecks()).toEqual([]);
    expect(await events("recovery:document")).toBe(0);
  });

  it("a wrong number, and a NIN the provider cannot check, name no photo", async () => {
    const d = deps({ kyc: counted(nameless()) });
    const token = await atIdentity(ADA_BANK, d);
    expect(await recoveryIdentity(d, token, { kind: "bvn", number: BVN })).toEqual(
      rejected("RECOVERY_NO_MATCH", `We couldn't match these details to a Settle account. Check the bank account and number. Wait a minute before you try again. ${SAFE_LINE}`),
    );
    const none = createFakeKyc({ store: memoryStore(), idKinds: [], documentNames: false });
    const out = await recoveryIdentity(deps({ kyc: counted(none) }), await atIdentity(NOBODY_BANK), { kind: "nin", number: NIN });
    expect(out).toMatchObject({ kind: "rejected", message: `We can't check a NIN right now. Use your BVN if you verified one. ${SAFE_LINE}` });
  });
});

describe("recoveryDocument", () => {
  it("stores the check, submitted with its own id as ref, and moves to contact; a null user too", async () => {
    for (const bank of [ADA_BANK, NOBODY_BANK]) {
      const token = await atIdentity(bank);
      expect(await recoveryDocument(deps(), token, { front: JPEG, selfie: JPEG })).toEqual(ok({ step: "contact" }));
      const row = await attempt(token);
      expect(row?.step).toBe("contact");
      const [check] = await t.owner<{ id: string; user_id: string | null; status: string; provider_ref: string; purpose: string }[]>`
        select id, user_id, status, provider_ref, purpose from identity_checks where id = ${row?.document_check_id ?? null}`;
      expect(check).toMatchObject({ user_id: bank === ADA_BANK ? ADA : null, status: "pending", purpose: "recovery", provider_ref: `doc_${check?.id}` });
    }
    expect(calls.submit).toBe(2);
  });

  it("the document guard and cap are the bank account's: the same RATE_LIMITED for a null and a real account, nothing submitted", async () => {
    const seen: Array<{ guard: Outcome<unknown>; cap: Outcome<unknown> }> = [];
    for (const bank of [NOBODY_BANK, ADA_BANK]) {
      const before = { submit: calls.submit, checks: (await recoveryChecks()).length };
      expect(await recoveryDocument(deps(), await atIdentity(bank), { front: JPEG, selfie: JPEG })).toEqual(ok({ step: "contact" }));
      // A second attempt within 30 s: the guard.
      const guarded = await atIdentity(bank);
      const guard = await recoveryDocument(deps(), guarded, { front: JPEG, selfie: JPEG });
      expect(guard).toEqual(rejected("RATE_LIMITED", `Wait a minute before you try again. ${SAFE_LINE}`));
      expect(await attempt(guarded)).toMatchObject({ step: "identity", document_check_id: null });
      // Two more after the guard, then the cap.
      for (let n = 1; n < 3; n++) {
        clock.advance(31_000);
        expect(await recoveryDocument(deps(), n === 1 ? guarded : await atIdentity(bank), { front: JPEG, selfie: JPEG })).toEqual(ok({ step: "contact" }));
      }
      clock.advance(31_000);
      const capped = await atIdentity(bank);
      const cap = await recoveryDocument(deps(), capped, { front: JPEG, selfie: JPEG });
      expect(cap).toEqual(rejected("RATE_LIMITED", `You've sent photos too many times today. Try again tomorrow. ${SAFE_LINE}`));
      expect(await attempt(capped)).toMatchObject({ step: "identity", document_check_id: null });
      expect(calls.submit - before.submit).toBe(3);
      expect((await recoveryChecks()).length - before.checks).toBe(3);
      seen.push({ guard, cap });
      clock.advance(31_000);
    }
    expect(seen[1]).toEqual(seen[0]);
  });

  it("a refused document spends one of the day's submissions: after three, the fourth is the cap's RATE_LIMITED and nothing is sent", async () => {
    const refused: KycProvider = { ...kyc, submitDocument: async () => rejected("UPLOAD_INVALID", "blurry") };
    const token = await atIdentity();
    for (let n = 0; n < 3; n++) expect(codeOf(await recoveryDocument(deps({ kyc: counted(refused) }), token, { front: JPEG, selfie: JPEG }))).toBe("UPLOAD_INVALID");
    expect(calls.submit).toBe(3);
    expect(await recoveryDocument(deps(), token, { front: JPEG, selfie: JPEG })).toEqual(rejected("RATE_LIMITED", `You've sent photos too many times today. Try again tomorrow. ${SAFE_LINE}`));
    expect(calls.submit).toBe(3);
    expect(await attempt(token)).toMatchObject({ step: "identity", document_check_id: null });
  });

  it("a document on Ada's second account is submitted, not held by her first account's guard", async () => {
    await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, ...ADA_OTHER_BANK, accountName: "OKAFOR ADA CHIOMA", verified: true, now: NOW }));
    expect(await recoveryDocument(deps(), await atIdentity(ADA_BANK), { front: JPEG, selfie: JPEG })).toEqual(ok({ step: "contact" }));
    const other = await atIdentity(ADA_OTHER_BANK);
    expect(await recoveryDocument(deps(), other, { front: JPEG, selfie: JPEG })).toEqual(ok({ step: "contact" }));
    expect(calls.submit).toBe(2);
    expect((await attempt(other))?.document_check_id).not.toBeNull();
  });

  it("a document with no answer or refused allows an immediate retry, which is submitted, stored pending and linked", async () => {
    const token = await atIdentity();
    const down: KycProvider = { ...counted(kyc), submitDocument: async () => unknown("timeout") };
    const refused: KycProvider = { ...counted(kyc), submitDocument: async () => rejected("UPLOAD_INVALID", "blurry") };
    expect(codeOf(await recoveryDocument(deps({ kyc: down }), token, { front: JPEG, selfie: JPEG }))).toBe("VERIFICATION_UNAVAILABLE");
    expect(codeOf(await recoveryDocument(deps({ kyc: refused }), token, { front: JPEG, selfie: JPEG }))).toBe("UPLOAD_INVALID");
    expect(await recoveryDocument(deps(), token, { front: JPEG, selfie: JPEG })).toEqual(ok({ step: "contact" }));
    const row = await attempt(token);
    expect(row?.step).toBe("contact");
    expect((await recoveryChecks()).map((c) => c.status)).toEqual(["rejected", "pending"]);
    const [check] = await t.owner<{ status: string }[]>`select status from identity_checks where id = ${row?.document_check_id ?? null}`;
    expect(check?.status).toBe("pending");
  });

  it("no answer from the provider is VERIFICATION_UNAVAILABLE and stores nothing", async () => {
    const token = await atIdentity();
    const down: KycProvider = { ...kyc, submitDocument: async () => unknown("timeout") };
    expect(codeOf(await recoveryDocument(deps({ kyc: down }), token, { front: JPEG, selfie: JPEG }))).toBe("VERIFICATION_UNAVAILABLE");
    expect(await recoveryChecks()).toEqual([]);
    expect((await attempt(token))?.step).toBe("identity");
  });

  it("an image that is not a JPEG or PNG is UPLOAD_INVALID", async () => {
    const token = await atIdentity();
    expect(codeOf(await recoveryDocument(deps(), token, { front: new Uint8Array([1, 2, 3, 4]), selfie: JPEG }))).toBe("UPLOAD_INVALID");
    expect(calls.submit).toBe(0);
  });
});

describe("recoveryBankBuckets", () => {
  it("names every limit a recovery spends on its bank account, and nothing else", async () => {
    const token = await atIdentity();
    const key = (await t.owner<{ bank_key: string }[]>`select bank_key from recovery_attempts where token_sha256 = ${sha(token)}`)[0]?.bank_key ?? "";
    // A NIN try (the try cap, the call budget and the minute guard), then a document (its cap and guard).
    expect(codeOf(await recoveryIdentity(deps(), token, { kind: "nin", number: "12345678909" }))).toBe("RECOVERY_NO_MATCH");
    later();
    expect(await recoveryDocument(deps(), token, { front: JPEG, selfie: JPEG })).toEqual(ok({ step: "contact" }));
    const spent = (await t.owner<{ bucket: string }[]>`select distinct bucket from rate_events where bucket like 'recovery:%' order by bucket`).map((r) => r.bucket);
    expect(spent).toEqual([...recoveryBankBuckets(key)].sort());
    expect(recoveryBankBuckets(key)).toHaveLength(5);
  });
});

describe("recoveryContact and recoveryVerify", () => {
  it("a contact on another account is CONTACT_IN_USE", async () => {
    await holds(ADA, { bvn: BVN });
    const token = await atIdentity();
    await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN });
    const out = await recoveryContact(deps(), token, { kind: "email", value: " Bob@Example.com " });
    expect(out).toEqual(rejected("CONTACT_IN_USE", "This email or phone can't be used. Try another."));
    expect((await attempt(token))?.step).toBe("contact");
    expect(await notifier.sent()).toEqual([]);
  });

  it("after proof, probing held contacts spends the code buckets: the attempt's limit of answers, then RATE_LIMITED", async () => {
    const CAROL = "0192f0a0-0000-7000-8000-0000000000c3";
    const DAN = "0192f0a0-0000-7000-8000-0000000000d4";
    await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${CAROL}, 'carol', 'Carol', 'ready', 1), (${DAN}, 'dan', 'Dan', 'ready', 1)`;
    await t.owner`insert into contacts (kind, value, user_id) values ('email', 'carol@example.com', ${CAROL}), ('email', 'dan@example.com', ${DAN})`;
    await holds(ADA, { bvn: BVN });
    const token = await atIdentity();
    await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN });
    const answers: string[] = [];
    for (const value of ["bob@example.com", "carol@example.com", "dan@example.com", "bob@example.com"]) {
      answers.push(codeOf(await recoveryContact(deps(), token, { kind: "email", value })));
    }
    expect(answers).toEqual(["CONTACT_IN_USE", "CONTACT_IN_USE", "CONTACT_IN_USE", "RATE_LIMITED"]);
    expect(await events(`recovery:code:${await attemptId(token)}`)).toBe(3);
    expect(await events("code:contact:email:bob@example.com")).toBe(1);
    expect(await notifier.sent()).toEqual([]);
  });

  it("verify installs only the contact whose code was entered, even if the contact changes in between", async () => {
    await holds(ADA, { bvn: BVN });
    const token = await atIdentity();
    await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN });
    expect(await recoveryContact(deps(), token, NEW_EMAIL)).toEqual(ok({ step: "verify" }));
    const code = (await notifier.lastCode(NEW_EMAIL.value)) ?? "";
    const other = { kind: "email" as const, value: "other@new.example" };
    // Right after verify consumes the code for NEW_EMAIL, another contact is set and its send fails.
    const d = deps({
      uow: pausing(async () => {
        expect(codeOf(await recoveryContact(deps({ notifier: failingNotifier }), token, other))).toBe("PROVIDER_UNAVAILABLE");
      }),
    });
    const out = await recoveryVerify(d, token, { code, userAgent: "x" });
    expect(out.kind === "ok" && out.value.session).toBeFalsy();
    expect(await t.owner`select 1 from contact_changes`).toEqual([]);
    expect(await contacts()).toEqual([{ kind: "email", value: "ada@example.com" }, { kind: "phone", value: "+2348011111111" }]);
    expect((await attempt(token))?.step).toBe("verify");
  });

  it("before proof a held contact and a free one are answered alike and both take the buckets; the held one is refused after proof", async () => {
    const held = await atIdentity();
    await recoveryDocument(deps(), held, { front: JPEG, selfie: JPEG });
    clock.advance(31_000);
    const free = await atIdentity();
    await recoveryDocument(deps(), free, { front: JPEG, selfie: JPEG });
    const bob = { kind: "email" as const, value: "bob@example.com" };
    const a = await recoveryContact(deps(), held, bob);
    const b = await recoveryContact(deps(), free, NEW_EMAIL);
    expect(a).toEqual(ok({ step: "verify" }));
    expect(b).toEqual(a);
    expect(await events("code:contact:email:bob@example.com")).toBe(1);
    expect(await events(`code:contact:email:${NEW_EMAIL.value}`)).toBe(1);
    expect(await events(`recovery:code:${await attemptId(held)}`)).toBe(1);
    expect(await events(`recovery:code:${await attemptId(free)}`)).toBe(1);
    // The document is approved (only the check: verify reads it), and the code is right: now it may say so.
    const checkId = (await attempt(held))?.document_check_id ?? "";
    await t.uow.run((r) => r.compliance.decideCheck(checkId, "approved", clock.now()));
    const code = await notifier.lastCode(bob.value);
    expect(await recoveryVerify(deps(), held, { code: code ?? "", userAgent: "x" })).toEqual(rejected("CONTACT_IN_USE", "This email or phone can't be used. Try another."));
    expect((await attempt(held))?.step).toBe("contact");
    expect(await t.owner`select 1 from contact_changes`).toEqual([]);
    // And once proved, the contact step refuses it straight away.
    expect(codeOf(await recoveryContact(deps(), held, bob))).toBe("CONTACT_IN_USE");
    expect(await contacts("0192f0a0-0000-7000-8000-0000000000b2")).toEqual([{ kind: "email", value: "bob@example.com" }]);
  });

  it("on the document route a held contact is caught at completion, and the attempt goes back to contact", async () => {
    const token = await atIdentity();
    await recoveryDocument(deps(), token, { front: JPEG, selfie: JPEG });
    const bob = { kind: "email" as const, value: "bob@example.com" };
    expect(await contactAndVerify(token, deps(), bob)).toEqual(ok({ step: "awaiting_review" }));
    const row = await attempt(token);
    await t.uow.run((r) => r.compliance.decideCheck(row?.document_check_id ?? "", "approved", clock.now()));
    expect(codeOf(await completeRecovery(deps(), await attemptId(token)))).toBe("CONTACT_IN_USE");
    expect((await attempt(token))?.step).toBe("contact");
    expect(await t.owner`select 1 from contact_changes`).toEqual([]);
    expect(await contacts()).toEqual([{ kind: "email", value: "ada@example.com" }, { kind: "phone", value: "+2348011111111" }]);
  });

  it("the answer never echoes the contact, and a wrong code three times kills the code", async () => {
    await holds(ADA, { bvn: BVN });
    const token = await atIdentity();
    await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN });
    const sent = await recoveryContact(deps(), token, NEW_EMAIL);
    expect(sent).toEqual(ok({ step: "verify" }));
    expect(JSON.stringify(sent)).not.toContain("new.example");
    const code = await notifier.lastCode(NEW_EMAIL.value);
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 3; i++) expect(codeOf(await recoveryVerify(deps(), token, { code: wrong, userAgent: "x" }))).toBe("CODE_INVALID");
    expect(codeOf(await recoveryVerify(deps(), token, { code: code ?? "", userAgent: "x" }))).toBe("CODE_INVALID");
    // A new code works.
    const done = await contactAndVerify(token);
    expect(done.kind === "ok" && done.value.step).toBe("done");
  });

  it("an expired code is CODE_EXPIRED", async () => {
    await holds(ADA, { bvn: BVN });
    const token = await atIdentity();
    await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN });
    await recoveryContact(deps(), token, NEW_EMAIL);
    const code = await notifier.lastCode(NEW_EMAIL.value);
    clock.advance(600_000);
    expect(codeOf(await recoveryVerify(deps(), token, { code: code ?? "", userAgent: "x" }))).toBe("CODE_EXPIRED");
  });

  it("a verify with no live code (its send failed, or a race cleared it) asks for a new one, and a new code works", async () => {
    await holds(ADA, { bvn: BVN });
    const token = await atIdentity();
    await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN });
    expect(codeOf(await recoveryContact(deps({ notifier: failingNotifier }), token, NEW_EMAIL))).toBe("PROVIDER_UNAVAILABLE");
    expect((await attempt(token))?.step).toBe("verify");
    expect(await recoveryVerify(deps(), token, { code: "123456", userAgent: "x" })).toEqual(rejected("CODE_EXPIRED", "That code has expired. Ask for a new one."));
    const done = await contactAndVerify(token);
    expect(done.kind === "ok" && done.value.step).toBe("done");
  });

  it("too many codes is RATE_LIMITED and says the money is safe", async () => {
    await holds(ADA, { bvn: BVN });
    const token = await atIdentity();
    await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN });
    for (let i = 0; i < 3; i++) expect(await recoveryContact(deps(), token, NEW_EMAIL)).toEqual(ok({ step: "verify" }));
    expect(await recoveryContact(deps(), token, NEW_EMAIL)).toEqual(rejected("RATE_LIMITED", `Too many codes were sent. Wait a few minutes and try again. ${SAFE_LINE}`));
  });

  it("every old session is revoked", async () => {
    await holds(ADA, { bvn: BVN });
    const sessions = [await oldSession(), await oldSession()];
    const bobs = await oldSession(BOB);
    const token = await atIdentity();
    await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN });
    const done = await contactAndVerify(token);
    if (done.kind !== "ok" || !done.value.session) throw new Error("not done");
    for (const s of sessions) expect(await resolveSession(deps(), s)).toBeNull();
    expect(await resolveSession(deps(), bobs)).toMatchObject({ userId: BOB });
    expect(await resolveSession(deps(), done.value.session)).toMatchObject({ userId: ADA });
  });

  it("old contacts get contact_changed with a not-me link, and the new contact gets recovery_complete", async () => {
    await holds(ADA, { bvn: BVN });
    const token = await atIdentity();
    await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN });
    await contactAndVerify(token);
    const [change] = await t.owner<{ id: string; not_me_token_sha256: string }[]>`select id, not_me_token_sha256 from contact_changes where user_id = ${ADA}`;
    if (!change) throw new Error("no change");
    const queued = await t.owner<{ key: string; payload: Record<string, unknown> }[]>`select key, payload from outbox where topic = ${NOTIFY_SECURITY} order by key`;
    expect(queued).toEqual([
      { key: `contact_changed:${change.id}:email`, payload: { template: "contact_changed", changeId: change.id, channel: "email" } },
      { key: `contact_changed:${change.id}:sms`, payload: { template: "contact_changed", changeId: change.id, channel: "sms" } },
      { key: `recovery_complete:${change.id}:email`, payload: { template: "recovery_complete", changeId: change.id, channel: "email" } },
    ]);
    // The outbox holds ids only: no contact and no token.
    const raw = JSON.stringify(queued);
    expect(raw).not.toContain("example");
    expect(raw).not.toContain(notMeToken(SECRET, change.id));
    const read = await t.uow.run((r) => r.recovery.contactChangeById(change.id));
    expect(read).toMatchObject({
      oldContacts: [{ kind: "email", value: "ada@example.com" }, { kind: "phone", value: "+2348011111111" }],
      newContact: NEW_EMAIL,
      holdUntil: new Date(NOW.getTime() + 86_400_000),
      notMeExpiresAt: new Date(NOW.getTime() + 2_592_000_000),
    });
    // recovery_complete tells the new contact when money can leave: the change's hold, nothing personal.
    const complete = await contactChangeNotice({ uow: t.uow, notMeTokenSecret: SECRET, log: silent, reporter: { capture: () => {}, message: () => {} } }, "recovery_complete", change.id);
    expect(complete).toEqual({ ok: true, recipients: [NEW_EMAIL], data: { until: new Date(NOW.getTime() + 86_400_000).toISOString() } });
  });

  it("both notices name the later unlock when an earlier, longer money-out lock already runs past the hold", async () => {
    const longer = new Date(NOW.getTime() + 3 * 86_400_000);
    await t.uow.run((r) => r.accounts.extendMoneyOutLock(ADA, longer));
    await holds(ADA, { bvn: BVN });
    const token = await atIdentity();
    await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN });
    await contactAndVerify(token);
    const [change] = await t.owner<{ id: string }[]>`select id from contact_changes where user_id = ${ADA}`;
    if (!change) throw new Error("no change");
    const notice = (template: "contact_changed" | "recovery_complete") =>
      contactChangeNotice({ uow: t.uow, notMeTokenSecret: SECRET, log: silent, reporter: { capture: () => {}, message: () => {} } }, template, change.id);
    for (const template of ["contact_changed", "recovery_complete"] as const) {
      const n = await notice(template);
      if (!n.ok) throw new Error(`no notice: ${n.reason}`);
      expect(n.data["until"]).toBe(longer.toISOString());
    }
  });

  it("a document approved before the code is verified completes on verify", async () => {
    const token = await atIdentity();
    await recoveryDocument(deps(), token, { front: JPEG, selfie: JPEG });
    const checkId = (await attempt(token))?.document_check_id;
    if (!checkId) throw new Error("no check");
    // Approved while the attempt is at contact, by the check alone (no identity_passed_at): verify reads the check.
    await t.uow.run((r) => r.compliance.decideCheck(checkId, "approved", clock.now()));
    expect((await attempt(token))?.identity_passed_at).toBeNull();
    const done = await contactAndVerify(token);
    if (done.kind !== "ok" || !done.value.session) throw new Error(`not done: ${JSON.stringify(done)}`);
    expect(done.value.step).toBe("done");
    expect(await resolveSession(deps(), done.value.session)).toMatchObject({ userId: ADA });
  });

  it("a pending document waits at awaiting_review after the code", async () => {
    const token = await atIdentity();
    await recoveryDocument(deps(), token, { front: JPEG, selfie: JPEG });
    expect(await contactAndVerify(token)).toEqual(ok({ step: "awaiting_review" }));
    expect((await attempt(token))?.step).toBe("awaiting_review");
    expect(await t.owner`select 1 from contact_changes`).toEqual([]);
  });
});

describe("completing from verify", () => {
  it("a sweep and a completion that run while verify completes change nothing: one change, one set of notices, a session from verify", async () => {
    await holds(ADA, { bvn: BVN });
    const token = await atIdentity();
    await recoveryIdentity(deps(), token, { kind: "bvn", number: BVN });
    expect(await recoveryContact(deps(), token, NEW_EMAIL)).toEqual(ok({ step: "verify" }));
    const code = (await notifier.lastCode(NEW_EMAIL.value)) ?? "";
    const id = await attemptId(token);
    const others: unknown[] = [];
    // Right after verify's code transaction commits: the worker's completion and its sweep get their turn.
    const d = deps({
      uow: pausing(async () => {
        others.push(await completeRecovery(deps(), id));
        others.push(await completeAwaitingRecoveries({ uow: t.uow, clock, log: silent, completeRecovery: (x) => completeRecovery(deps(), x) }));
        others.push(await t.uow.run((r) => r.recovery.awaitingCompletion(10, { now: clock.now(), notMeTtlSeconds: 2_592_000, maxAgeMs: RECOVERY_AWAITING_MAX_MS })));
      }),
    });
    const verified = await recoveryVerify(d, token, { code, userAgent: "x" });
    expect(others).toEqual([ok({ step: "verify" }), true, []]);
    if (verified.kind !== "ok" || !verified.value.session) throw new Error(`no session: ${JSON.stringify(verified)}`);
    expect(verified.value.step).toBe("done");
    expect(await resolveSession(deps(), verified.value.session)).toMatchObject({ userId: ADA });
    expect((await attempt(token))?.step).toBe("done");
    expect(await t.owner`select 1 from contact_changes`).toHaveLength(1);
    expect(await t.owner`select key from outbox where topic = ${NOTIFY_SECURITY}`).toHaveLength(3);
  });
});

describe("logs", () => {
  it("carry ids only, through a BVN, a NIN and a document recovery", async () => {
    const lines: unknown[] = [];
    const capture: Logger = { info: (...a) => void lines.push(a), warn: (...a) => void lines.push(a), error: (...a) => void lines.push(a), child: () => capture };
    const d = deps({ log: capture });
    const secrets: string[] = [BVN, NIN, ADA_BANK.accountNumber, NEW_EMAIL.value];
    // BVN (Ada holds both: the NIN must then be hers).
    await holds(ADA, { bvn: BVN, nin: NIN });
    const bvn = await atIdentity(ADA_BANK, d);
    await recoveryIdentity(d, bvn, { kind: "bvn", number: "22345678909" });
    later();
    await recoveryIdentity(d, bvn, { kind: "bvn", number: BVN });
    const first = await contactAndVerify(bvn, d);
    if (first.kind !== "ok" || !first.value.session) throw new Error("bvn not done");
    secrets.push(bvn, first.value.session);
    // NIN, to a new phone, once the first change's 24 h hold has ended (one recovery change per hold period).
    clock.advance(86_400_000 + 61_000);
    const nin = await atIdentity(ADA_BANK, d);
    expect(await recoveryIdentity(d, nin, { kind: "nin", number: NIN })).toEqual(ok({ step: "contact" }));
    const phone = { kind: "phone" as const, value: "+2348077777777" };
    const second = await contactAndVerify(nin, d, phone);
    if (second.kind !== "ok" || !second.value.session) throw new Error("nin not done");
    secrets.push(nin, second.value.session, phone.value);
    // A document, completed by the worker, past the second change's hold.
    clock.advance(86_400_000 + 61_000);
    const doc = await atIdentity(ADA_BANK, d);
    await recoveryDocument(d, doc, { front: JPEG, selfie: JPEG });
    const third = { kind: "email" as const, value: "third@new.example" };
    expect(await contactAndVerify(doc, d, third)).toEqual(ok({ step: "awaiting_review" }));
    await t.uow.run(async (r) => r.compliance.decideCheck((await attempt(doc))?.document_check_id ?? "", "approved", clock.now()));
    expect(await completeRecovery({ ...d }, await attemptId(doc))).toEqual(ok({ step: "done" }));
    secrets.push(doc, third.value, SECRET);
    for (const c of await t.owner<{ id: string }[]>`select id from contact_changes`) secrets.push(notMeToken(SECRET, c.id));
    expect(await t.owner`select 1 from contact_changes`).toHaveLength(3);
    const text = JSON.stringify(lines);
    expect(lines.length).toBeGreaterThan(10);
    for (const secret of secrets) expect(text).not.toContain(secret);
  });
});

describe("recoveryCheckup", () => {
  it("records that the person confirmed their contacts", async () => {
    clock.advance(1_000);
    expect(await recoveryCheckup(deps(), ADA)).toEqual(ok({ checkedAt: new Date(NOW.getTime() + 1_000) }));
    const [row] = await t.owner<{ recovery_checked_at: Date }[]>`select recovery_checked_at from users where id = ${ADA}`;
    expect(row?.recovery_checked_at).toEqual(new Date(NOW.getTime() + 1_000));
  });
});
