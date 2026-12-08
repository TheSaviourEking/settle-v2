import { createFakeChain, createFakeKyc, createFakeNotifier, FixedClock, memoryStore, type FakeKyc, type FakeNotifier } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { ok, parseUsd, type Outcome } from "@settle/contracts";
import { userAvailable } from "@settle/domain";
import type { BankDirectory, ContactRef, Logger } from "@settle/ports";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { contactChangeNotice, notMeToken } from "../compliance/notices.js";
import { handleDepositHint } from "../deposits/recordDeposit.js";
import { issueSession } from "../identity/issue.js";
import { resolveSession } from "../identity/sessions.js";
import { detailOf } from "../payouts/refusal.js";
import { NOTIFY_SECURITY } from "../transfers/withdrawAddresses.js";
import { recoveryBank, recoveryContact, recoveryIdentity, recoveryVerify, startRecovery, type RecoveryDeps } from "./attempt.js";
import { notMe, notMeStatus } from "./notMe.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const BOB = "0192f0a0-0000-7000-8000-0000000000b2";
const NOW = new Date("2026-12-08T10:00:00Z");
const BVN = "22345678901";
const ADA_BANK = { bankCode: "058", accountNumber: "0123456789" };
const SECRET = "not-me-token-secret-0123456789abcdef";
const ADA_EMAIL = { kind: "email" as const, value: "ada@example.com" };
const ADA_PHONE = { kind: "phone" as const, value: "+2348011111111" };
const NEW_EMAIL = { kind: "email" as const, value: "thief@new.example" };
const NEW_PHONE = { kind: "phone" as const, value: "+2348099999999" };
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: true, tier2Enabled: true, tier3Enabled: true, recoveryEnabled: true, tier2RequiresBvn: true };
const TTL_MS = RISK.notMeTokenTtlSeconds * 1000;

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
  logs.length = 0;
  await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada', 'ready', 2), (${BOB}, 'bob', 'Bob', 'ready', 1)`;
  await t.owner`insert into contacts (kind, value, user_id) values ('email', ${ADA_EMAIL.value}, ${ADA}), ('phone', ${ADA_PHONE.value}, ${ADA}), ('email', 'bob@example.com', ${BOB})`;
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
const random = { bytes: (n: number) => new Uint8Array(randomBytes(n)), digits: (n: number) => Array.from({ length: n }, () => String(randomInt(10))).join("") };
const recoveryDeps = (): RecoveryDeps => ({ uow: t.uow, clock, random, notifier, pepper: "test-pepper", banks, kyc, log, notMeTokenSecret: SECRET });
const deps = () => ({ uow: t.uow, clock, log });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const contacts = (userId = ADA) => t.owner<{ kind: string; value: string }[]>`select kind, value from contacts where user_id = ${userId} order by kind, value`;
const frozenAt = async (userId = ADA) => (await t.owner<{ frozen_at: Date | null }[]>`select frozen_at from users where id = ${userId}`)[0]?.frozen_at;
const undoneAt = async (changeId: string) => (await t.owner<{ undone_at: Date | null }[]>`select undone_at from contact_changes where id = ${changeId}`)[0]?.undone_at;
const cases = () => t.owner<{ user_id: string; kind: string; subject_id: string; status: string }[]>`select user_id, kind, subject_id, status from compliance_cases order by opened_at, id`;
const frozenNotices = () =>
  t.owner<{ key: string; payload: Record<string, unknown> }[]>`select key, payload from outbox where topic = ${NOTIFY_SECURITY} and key like 'account_frozen:%' order by key`;
const oldSession = (userId = ADA) => t.uow.run((r) => issueSession(r, random, { userId, userAgent: "old", now: clock.now() }));

/** A full BVN recovery of Ada's account onto `contact`: the change id, its not-me token and the new session. */
async function recover(contact: ContactRef): Promise<{ changeId: string; token: string; session: string }> {
  const s = await startRecovery(recoveryDeps());
  if (s.kind !== "ok") throw new Error("no start");
  const attempt = s.value.token;
  expect(await recoveryBank(recoveryDeps(), attempt, ADA_BANK)).toEqual(ok({ step: "identity" }));
  expect(await recoveryIdentity(recoveryDeps(), attempt, { kind: "bvn", number: BVN })).toEqual(ok({ step: "contact" }));
  expect(await recoveryContact(recoveryDeps(), attempt, contact)).toEqual(ok({ step: "verify" }));
  const code = await notifier.lastCode(contact.value);
  if (!code) throw new Error("no code");
  const done = await recoveryVerify(recoveryDeps(), attempt, { code, userAgent: "thief" });
  if (done.kind !== "ok" || done.value.step !== "done" || !done.value.session) throw new Error(`not done: ${JSON.stringify(done)}`);
  const [change] = await t.owner<{ id: string }[]>`select id from contact_changes where user_id = ${ADA} order by created_at desc, id desc limit 1`;
  if (!change) throw new Error("no change");
  return { changeId: change.id, token: notMeToken(SECRET, change.id), session: done.value.session };
}
const used = (o: Outcome<unknown>) => ({ code: o.kind === "rejected" ? o.code : o.kind, state: detailOf(o)?.["state"] });

describe("notMe", () => {
  it("not me restores the old contacts, signs out everywhere and freezes", async () => {
    const before = await oldSession();
    const { changeId, token, session } = await recover(NEW_EMAIL);
    const thiefLater = await oldSession();
    expect(await contacts()).toEqual([NEW_EMAIL, ADA_PHONE]);
    expect(await notMeStatus(deps(), token)).toBe("live");
    clock.advance(3_600_000);
    expect(await notMe(deps(), { token })).toEqual(ok({ frozen: true }));
    expect(await contacts()).toEqual([ADA_EMAIL, ADA_PHONE]);
    for (const s of [before, session, thiefLater]) expect(await resolveSession(recoveryDeps(), s)).toBeNull();
    expect(await frozenAt()).toEqual(clock.now());
    expect(await undoneAt(changeId)).toEqual(clock.now());
    expect(await cases()).toEqual([{ user_id: ADA, kind: "not_me", subject_id: changeId, status: "open" }]);
    expect(await notMeStatus(deps(), token)).toBe("used");
    // Bob is untouched.
    expect(await frozenAt(BOB)).toBeNull();
    expect(await contacts(BOB)).toEqual([{ kind: "email", value: "bob@example.com" }]);
  });

  it("pressing it twice is NOT_ME_USED", async () => {
    const { token } = await recover(NEW_EMAIL);
    expect(await notMe(deps(), { token })).toEqual(ok({ frozen: true }));
    const first = await frozenAt();
    const notices = await frozenNotices();
    clock.advance(60_000);
    const fresh = await oldSession();
    const again = await notMe(deps(), { token });
    expect(used(again)).toEqual({ code: "NOT_ME_USED", state: "used" });
    // Nothing changed: the freeze time, the case, the notices, the contacts and a session made since.
    expect(await frozenAt()).toEqual(first);
    expect(await cases()).toHaveLength(1);
    expect(await frozenNotices()).toEqual(notices);
    expect(await contacts()).toEqual([ADA_EMAIL, ADA_PHONE]);
    expect(await resolveSession(recoveryDeps(), fresh)).toMatchObject({ userId: ADA });
  });

  it("two presses at once: one freezes, the other is used", async () => {
    const { token } = await recover(NEW_EMAIL);
    const both = await Promise.all([notMe(deps(), { token }), notMe(deps(), { token })]);
    expect(both.map(used).sort((a, b) => String(a.code).localeCompare(String(b.code)))).toEqual([{ code: "NOT_ME_USED", state: "used" }, { code: "ok", state: undefined }]);
    expect(await cases()).toHaveLength(1);
    expect(await frozenNotices()).toHaveLength(2);
    expect(await contacts()).toEqual([ADA_EMAIL, ADA_PHONE]);
  });

  it("an older change's token freezes but restores nothing newer", async () => {
    const first = await recover(NEW_EMAIL);
    clock.advance(61_000);
    const second = await recover(NEW_PHONE);
    expect(await contacts()).toEqual([NEW_EMAIL, NEW_PHONE]);
    expect(await notMe(deps(), { token: first.token })).toEqual(ok({ frozen: true }));
    // Frozen, its case opened, and only the older change undone: the newer contacts stay.
    expect(await contacts()).toEqual([NEW_EMAIL, NEW_PHONE]);
    expect(await frozenAt()).toEqual(clock.now());
    expect(await undoneAt(first.changeId)).toEqual(clock.now());
    expect(await undoneAt(second.changeId)).toBeNull();
    expect(await cases()).toEqual([{ user_id: ADA, kind: "not_me", subject_id: first.changeId, status: "open" }]);
    // Every session is still signed out.
    expect(await resolveSession(recoveryDeps(), second.session)).toBeNull();
    // The newer change's own token still works and restores its snapshot; a second case opens for it.
    clock.advance(1_000);
    expect(await notMe(deps(), { token: second.token })).toEqual(ok({ frozen: true }));
    expect(await contacts()).toEqual([NEW_EMAIL, ADA_PHONE]);
    expect(await frozenAt()).toEqual(new Date(clock.now().getTime() - 1_000));
    expect((await cases()).map((c) => c.subject_id)).toEqual([first.changeId, second.changeId]);
  });

  it("an older change's token sends account_frozen to that change's old contacts", async () => {
    const first = await recover(NEW_EMAIL);
    clock.advance(61_000);
    await recover(NEW_PHONE);
    expect(await notMe(deps(), { token: first.token })).toEqual(ok({ frozen: true }));
    expect(await frozenNotices()).toEqual([
      { key: `account_frozen:${first.changeId}:email`, payload: { template: "account_frozen", changeId: first.changeId, channel: "email" } },
      { key: `account_frozen:${first.changeId}:sms`, payload: { template: "account_frozen", changeId: first.changeId, channel: "sms" } },
    ]);
    const notice = await contactChangeNotice({ uow: t.uow, notMeTokenSecret: SECRET, log, reporter: { capture: () => {} } }, "account_frozen", first.changeId);
    expect(notice).toEqual({ ok: true, recipients: [ADA_EMAIL, ADA_PHONE], data: {} });
  });

  it("an expired token is NOT_ME_USED with state expired and changes nothing", async () => {
    const { changeId, token } = await recover(NEW_EMAIL);
    clock.advance(TTL_MS);
    expect(await notMeStatus(deps(), token)).toBe("expired");
    expect(used(await notMe(deps(), { token }))).toEqual({ code: "NOT_ME_USED", state: "expired" });
    expect(await contacts()).toEqual([NEW_EMAIL, ADA_PHONE]);
    expect(await frozenAt()).toBeNull();
    expect(await undoneAt(changeId)).toBeNull();
    expect(await cases()).toEqual([]);
    expect(await frozenNotices()).toEqual([]);
    // No session was revoked (the thief's has simply aged out by now).
    expect(await t.owner`select 1 from sessions where user_id = ${ADA} and revoked_at is not null`).toEqual([]);
    // One millisecond before, it was live.
    clock.advance(-1);
    expect(await notMeStatus(deps(), token)).toBe("live");
  });

  it("an unknown token's status is expired", async () => {
    await recover(NEW_EMAIL);
    for (const token of ["nope", "", notMeToken("another-secret-0123456789abcdef", "x"), "a".repeat(5000)]) {
      expect(await notMeStatus(deps(), token)).toBe("expired");
      expect(used(await notMe(deps(), { token }))).toEqual({ code: "NOT_ME_USED", state: "expired" });
    }
    expect(await frozenAt()).toBeNull();
    expect(await cases()).toEqual([]);
  });

  it("account_frozen goes to the restored contacts", async () => {
    const { changeId, token } = await recover(NEW_EMAIL);
    expect(await notMe(deps(), { token })).toEqual(ok({ frozen: true }));
    expect(await frozenNotices()).toEqual([
      { key: `account_frozen:${changeId}:email`, payload: { template: "account_frozen", changeId, channel: "email" } },
      { key: `account_frozen:${changeId}:sms`, payload: { template: "account_frozen", changeId, channel: "sms" } },
    ]);
    const notice = await contactChangeNotice({ uow: t.uow, notMeTokenSecret: SECRET, log, reporter: { capture: () => {} } }, "account_frozen", changeId);
    if (!notice.ok) throw new Error("no notice");
    expect(notice.recipients).toEqual(await contacts());
  });

  it("the not-me answer carries no contact", async () => {
    const { changeId, token } = await recover(NEW_EMAIL);
    logs.length = 0;
    const answers = [await notMe(deps(), { token }), await notMe(deps(), { token }), await notMe(deps(), { token: "unknown" })];
    expect(answers[0]).toEqual(ok({ frozen: true }));
    const [hash] = (await t.owner<{ h: string }[]>`select not_me_token_sha256 as h from contact_changes where id = ${changeId}`).map((r) => r.h);
    const text = JSON.stringify([answers, logs]);
    for (const secret of [ADA_EMAIL.value, ADA_PHONE.value, NEW_EMAIL.value, "2348011111111", "ada@", token, sha(token), hash ?? "?", SECRET]) {
      expect(text).not.toContain(secret);
    }
    // The log names the change (an id), never more.
    expect(logs).toContainEqual(expect.objectContaining({ event: "recovery.not_me", changeId, outcome: "frozen" }));
  });

  it("the frozen account still receives a deposit", async () => {
    const ADDR = "0xab12ab12ab12ab12ab12ab12ab12ab12ab12ab12";
    await t.owner`insert into wallet_accounts (id, user_id, provider, provider_account_id) values ('0192f0a0-0000-7000-8000-0000000000c1', ${ADA}, 'fake', 'acct-ada')`;
    await t.owner`insert into wallet_addresses (chain, address, user_id, provider_account_id) values ('base', ${ADDR}, ${ADA}, 'acct-ada')`;
    await t.owner`insert into ledger_accounts (key, kind, normal_side) values
      (${`user:${ADA}:available`}, 'user_available', 'credit'), ('holder:fake:acct-ada:USDC', 'holder', 'debit'), ('holder:fake:acct-ada:USDT', 'holder', 'debit')`;
    const { token } = await recover(NEW_EMAIL);
    expect(await notMe(deps(), { token })).toEqual(ok({ frozen: true }));
    expect(await frozenAt()).not.toBeNull();
    const chain = createFakeChain();
    const e = await chain.emit({ to: ADDR, amount: parseUsd("25") });
    await chain.confirm(e.txHash, 12);
    const depositDeps = { uow: t.uow, clock, observer: chain, random, payable: [{ chain: "base" as const, asset: "USDC" as const }], log, reporter: { capture: () => {} } };
    expect(await handleDepositHint(depositDeps, { chain: "base", txHash: e.txHash, firstSeenAt: clock.now() })).toBe("credited");
    expect(await t.uow.run((r) => r.ledger.balance(userAvailable(ADA)))).toBe(parseUsd("25"));
  });
});
