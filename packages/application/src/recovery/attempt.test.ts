import { createFakeKyc, createFakeNotifier, FixedClock, memoryStore, type FakeKyc, type FakeNotifier } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { ok, RecoveryResponse, rejected, unknown, type Outcome } from "@settle/contracts";
import { lagosDayStart } from "@settle/domain";
import type { BankDirectory, KycProvider, Logger } from "@settle/ports";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { notMeToken } from "../compliance/notices.js";
import { ID_CALLS_PER_DAY } from "../compliance/verifyId.js";
import { resolveSession } from "../identity/sessions.js";
import { issueSession } from "../identity/issue.js";
import { detailOf } from "../payouts/refusal.js";
import { NOTIFY_SECURITY } from "../transfers/withdrawAddresses.js";
import { recoveryBank, recoveryCheckup, recoveryContact, recoveryDocument, recoveryIdentity, recoveryVerify, startRecovery, type RecoveryDeps } from "./attempt.js";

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
/** One try in flight per attempt or user (the 60 s guard): sequential tries in a test wait past it. */
const later = () => clock.advance(61_000);

type Row = { step: string; user_id: string | null; identity_tries: number; identity_passed_at: Date | null; document_check_id: string | null };
const attempt = async (token: string) =>
  (await t.owner<Row[]>`select step, user_id, identity_tries, identity_passed_at, document_check_id from recovery_attempts where token_sha256 = ${sha(token)}`)[0];
const recoveryChecks = () => t.owner<{ kind: string; user_id: string | null; status: string; provider_ref: string | null }[]>`
  select kind, user_id, status, provider_ref from identity_checks where purpose = 'recovery' order by created_at, id`;
const tries = (userId = ADA) => t.uow.run((r) => r.compliance.countChecksSince(userId, ["bvn", "nin"], lagosDayStart(clock.now())));
const contacts = (userId = ADA) => t.owner<{ kind: string; value: string }[]>`select kind, value from contacts where user_id = ${userId} order by kind`;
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
async function contactAndVerify(token: string, d = deps(), contact = NEW_EMAIL) {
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
      expect(codeOf(out)).toBe("VERIFICATION_UNAVAILABLE");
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

  it("a resolved user at the daily try cap fails the try with no lookup", async () => {
    await holds(ADA, { nin: NIN });
    await t.uow.run(async (r) => {
      for (let i = 0; i < 3; i++) {
        await r.compliance.insertCheck({ id: crypto.randomUUID(), userId: ADA, purpose: "tier2", kind: "nin", number: NIN, providerRef: null, status: "mismatch", createdAt: NOW, decidedAt: NOW, pairCheckId: null, confirmVerdict: null });
      }
    });
    const token = await atIdentity();
    expect(codeOf(await recoveryIdentity(deps(), token, { kind: "nin", number: NIN }))).toBe("RECOVERY_NO_MATCH");
    expect(calls.lookup).toBe(0);
    expect((await attempt(token))?.identity_tries).toBe(1);
    expect(await recoveryChecks()).toEqual([]);
  });

  it("a try refused by the in-flight guard or the call budget fails the try with no row and no call", async () => {
    // The guard: a second try within 60 s on one attempt.
    const token = await atIdentity();
    const first = await recoveryIdentity(deps(), token, { kind: "nin", number: "12345678000" });
    expect(codeOf(first)).toBe("RECOVERY_NO_MATCH");
    const second = await recoveryIdentity(deps(), token, { kind: "nin", number: NIN });
    expect(second).toEqual(first);
    expect(calls.lookup).toBe(1);
    expect((await attempt(token))?.identity_tries).toBe(2);
    expect(await recoveryChecks()).toHaveLength(1);
    // The same for a null user's second try on one attempt.
    const nobody = await atIdentity(NOBODY_BANK);
    later();
    expect(await recoveryIdentity(deps(), nobody, { kind: "nin", number: NIN })).toEqual(first);
    expect(await recoveryIdentity(deps(), nobody, { kind: "nin", number: NIN })).toEqual(first);
    expect(calls.lookup).toBe(2);
    expect((await attempt(nobody))?.identity_tries).toBe(2);
    expect(await recoveryChecks()).toHaveLength(2);
    // The call budget: spent, so no call.
    later();
    await t.uow.run(async (r) => {
      for (let i = 0; i < ID_CALLS_PER_DAY; i++) await r.identity.consumeRate([{ bucket: `kyc:calls:${ADA}`, limit: 100, windowMs: 86_400_000 }], clock.now());
    });
    const budget = await atIdentity();
    expect(await recoveryIdentity(deps(), budget, { kind: "nin", number: NIN })).toEqual(first);
    expect(calls.lookup).toBe(2);
    expect((await attempt(budget))?.identity_tries).toBe(1);
    expect(await recoveryChecks()).toHaveLength(2);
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

  it("a user at the document cap gets the same answer and nothing is submitted", async () => {
    await t.uow.run(async (r) => {
      for (let i = 0; i < 3; i++) {
        await r.compliance.insertCheck({ id: crypto.randomUUID(), userId: ADA, purpose: "tier3", kind: "document", number: null, providerRef: null, status: "rejected", createdAt: NOW, decidedAt: NOW, pairCheckId: null, confirmVerdict: null });
      }
    });
    const token = await atIdentity();
    expect(await recoveryDocument(deps(), token, { front: JPEG, selfie: JPEG })).toEqual(ok({ step: "contact" }));
    expect(calls.submit).toBe(0);
    expect(await recoveryChecks()).toEqual([]);
    expect(await attempt(token)).toMatchObject({ step: "contact", document_check_id: null });
    // It never completes: verifying the code waits, as for a pending document.
    expect(await contactAndVerify(token)).toEqual(ok({ step: "awaiting_review" }));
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

  it("before identity has passed, any held contact is CONTACT_IN_USE, the account's own included", async () => {
    const token = await atIdentity();
    await recoveryDocument(deps(), token, { front: JPEG, selfie: JPEG });
    expect(codeOf(await recoveryContact(deps(), token, { kind: "email", value: "ada@example.com" }))).toBe("CONTACT_IN_USE");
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
  });

  it("a document approved before the code is verified completes on verify", async () => {
    const token = await atIdentity();
    await recoveryDocument(deps(), token, { front: JPEG, selfie: JPEG });
    const checkId = (await attempt(token))?.document_check_id;
    if (!checkId) throw new Error("no check");
    // Approved (as the poll would) while the attempt is at contact.
    await t.uow.run(async (r) => {
      await r.compliance.decideCheck(checkId, "approved", clock.now());
      const a = await r.recovery.attemptByDocumentCheck(checkId);
      if (a) await r.recovery.advanceAttempt(a.id, ["contact", "verify", "awaiting_review"], { identityPassedAt: clock.now() });
    });
    const done = await contactAndVerify(token);
    expect(done.kind === "ok" && done.value.step).toBe("done");
    expect(done.kind === "ok" && typeof done.value.session).toBe("string");
  });

  it("a pending document waits at awaiting_review after the code", async () => {
    const token = await atIdentity();
    await recoveryDocument(deps(), token, { front: JPEG, selfie: JPEG });
    expect(await contactAndVerify(token)).toEqual(ok({ step: "awaiting_review" }));
    expect((await attempt(token))?.step).toBe("awaiting_review");
    expect(await t.owner`select 1 from contact_changes`).toEqual([]);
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
