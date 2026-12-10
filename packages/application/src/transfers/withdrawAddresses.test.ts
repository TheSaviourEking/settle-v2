import { createFakeNotifier, createFakeScreening, FixedClock, memoryStore, type FakeScreening } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { Outcome } from "@settle/contracts";
import type { ScreeningProvider, StepUpPurpose } from "@settle/ports";
import { randomBytes, randomInt } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { requestStepUp } from "../identity/stepUp.js";
import { SANCTIONS_LIST_EMPTY, SANCTIONS_LIST_STALE } from "../screening/sanctionsList.js";
import { createUnconfiguredScreening } from "../screening/unconfigured.js";
import {
  addWithdrawAddress,
  checkWithdrawAddress,
  listWithdrawAddresses,
  NOTIFY_SECURITY,
  removeWithdrawAddress,
  withdrawAddressNotice,
  type WithdrawAddressDeps,
} from "./withdrawAddresses.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-11-19T10:00:00Z");
const DAY = 86_400_000;
const ADA_ADDR = "0x1200000000000000000000000000000000aaab34";
const BOB_ADDR = "0xb0b0000000000000000000000000000000000b0b";
// EIP-55 test vector: valid checksum.
const LEDGER = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const LEDGER_LOWER = LEDGER.toLowerCase();
const OTHER = "0x7777777777777777777777777777777777777777";
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: true, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true };

const random = {
  bytes: (n: number) => new Uint8Array(randomBytes(n)),
  digits: (n: number) => Array.from({ length: n }, () => String(randomInt(10))).join(""),
};

let clock: FixedClock;
let notifier: ReturnType<typeof createFakeNotifier>;
let screening: FakeScreening;
let screenCalls: number;

async function config(kind: string, version: number, value: unknown, from = "1970-01-01") {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${t.owner.json(value as never)}, ${from}, 'seed', 'test')`;
}

beforeEach(async () => {
  clock = new FixedClock(NOW);
  notifier = createFakeNotifier();
  screening = createFakeScreening({ store: memoryStore() });
  screenCalls = 0;
  await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada', 'ready', 2), (${BOB}, 'bob', 'Bob', 'ready', 2)`;
  await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA}), ('phone', '+2348030000001', ${ADA}), ('email', 'bob@example.com', ${BOB})`;
  await t.uow.run(async (r) => {
    await r.accounts.insertWallet({ userId: ADA, provider: "fake", providerAccountId: "acct-ada", addresses: [{ chain: "base", address: ADA_ADDR }], now: NOW });
    await r.accounts.insertWallet({ userId: BOB, provider: "fake", providerAccountId: "acct-bob", addresses: [{ chain: "base", address: BOB_ADDR }], now: NOW });
  });
  await config("fee_schedule", 1, { cashoutFeeBps: 80 });
  await config("limit_tiers", 1, LIMITS);
  await config("risk_settings", 1, RISK);
  await config("feature_flags", 1, FLAGS);
});

const counted = (s: ScreeningProvider): ScreeningProvider => ({
  ...s,
  screenAddress: (i) => {
    screenCalls += 1;
    return s.screenAddress(i);
  },
});
const deps = (over: Partial<WithdrawAddressDeps> = {}): WithdrawAddressDeps => ({ uow: t.uow, clock, screening: counted(screening), pepper: "test-pepper", ...over });
const codeOf = (o: Outcome<unknown>) => (o.kind === "rejected" ? o.code : o.kind);
const rows = () => t.owner<{ id: string; user_id: string; address: string; state: string }[]>`select id, user_id, address, state from withdraw_addresses order by created_at, id`;

async function codeFor(subjectId: string, userId = ADA, email = "ada@example.com", purpose: StepUpPurpose = "add_withdraw_address"): Promise<string> {
  const sent = await requestStepUp({ uow: t.uow, clock, notifier, pepper: "test-pepper", random }, { userId, purpose, subjectId });
  if (sent.kind !== "ok") throw new Error("step-up request failed");
  const code = await notifier.lastCode(email);
  if (!code) throw new Error("no code");
  return code;
}

async function check(address = LEDGER, label: string | undefined = "My Ledger", userId = ADA): Promise<string> {
  const c = await checkWithdrawAddress(deps(), userId, { address, ...(label !== undefined ? { label } : {}) });
  if (c.kind !== "ok") throw new Error(`check failed: ${JSON.stringify(c)}`);
  return c.value.pendingId;
}

/** Check, code, add: the whole Settings flow. */
async function save(address = LEDGER, label = "My Ledger"): Promise<string> {
  const pendingId = await check(address, label);
  const added = await addWithdrawAddress(deps(), ADA, { pendingId, code: await codeFor(pendingId) });
  if (added.kind !== "ok") throw new Error(`add failed: ${JSON.stringify(added)}`);
  return added.value.id;
}

describe("checkWithdrawAddress", () => {
  it("screens a valid address and stores it pending, lowercased, for ten minutes", async () => {
    const c = await checkWithdrawAddress(deps(), ADA, { address: LEDGER, label: "  My Ledger " });
    if (c.kind !== "ok") throw new Error(JSON.stringify(c));
    expect(c.value.expiresAt).toEqual(new Date(NOW.getTime() + 10 * 60_000));
    expect(await rows()).toEqual([{ id: c.value.pendingId, user_id: ADA, address: LEDGER_LOWER, state: "pending" }]);
    expect(screenCalls).toBe(1);
  });

  it("tier 1 cannot add an address", async () => {
    await t.owner`update users set tier = 1 where id = ${ADA}`;
    expect(codeOf(await checkWithdrawAddress(deps(), ADA, { address: LEDGER }))).toBe("TIER_REQUIRED");
    expect(await rows()).toEqual([]);
    expect(screenCalls).toBe(0);
  });

  it("a frozen account hears it is frozen, not TIER_REQUIRED, at any tier (141)", async () => {
    for (const tier of [1, 2]) {
      await t.owner`update users set tier = ${tier}, frozen_at = ${NOW} where id = ${ADA}`;
      const c = await checkWithdrawAddress(deps(), ADA, { address: LEDGER });
      expect(codeOf(c), `tier ${tier}`).toBe("ACCOUNT_FROZEN");
      expect(c.kind === "rejected" && c.message).toMatch(/frozen.*Nothing was saved\. Your balance is safe\./);
    }
    expect(await rows()).toEqual([]);
    expect(screenCalls).toBe(0);
    // Withdrawals switched off still say so first: no crypto word for a frozen account either.
    await config("feature_flags", 2, { ...FLAGS, withdrawalsEnabled: false });
    expect(codeOf(await checkWithdrawAddress(deps(), ADA, { address: LEDGER }))).toBe("WITHDRAWALS_OFF");
  });

  it("withdrawals switched off refuse with WITHDRAWALS_OFF", async () => {
    await config("feature_flags", 2, { ...FLAGS, withdrawalsEnabled: false });
    expect(codeOf(await checkWithdrawAddress(deps(), ADA, { address: LEDGER }))).toBe("WITHDRAWALS_OFF");
    expect(await rows()).toEqual([]);
  });

  it("an invalid checksum address is ADDRESS_INVALID", async () => {
    for (const bad of ["0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD", "0x123", "not an address", `0x${"0".repeat(40)}`]) {
      expect(codeOf(await checkWithdrawAddress(deps(), ADA, { address: bad })), bad).toBe("ADDRESS_INVALID");
    }
    expect(await rows()).toEqual([]);
    expect(screenCalls).toBe(0);
  });

  it("a Settle user's own address is refused", async () => {
    // Bob's address, in any case, and the user's own address too.
    for (const a of [BOB_ADDR, BOB_ADDR.replace(/b/g, "B"), ADA_ADDR]) {
      expect(codeOf(await checkWithdrawAddress(deps(), ADA, { address: a })), a).toBe("ADDRESS_IS_SETTLE_USER");
    }
    expect(await rows()).toEqual([]);
    expect(screenCalls).toBe(0);
  });

  it("a blocked address is refused and nothing is stored", async () => {
    await screening.block(LEDGER_LOWER);
    expect(codeOf(await checkWithdrawAddress(deps(), ADA, { address: LEDGER }))).toBe("ADDRESS_BLOCKED");
    expect(await rows()).toEqual([]);
  });

  it("screening unavailable refuses with SCREENING_UNAVAILABLE", async () => {
    const down: ScreeningProvider = { manifest: { provider: "x", chains: [] }, screenPerson: async () => ({ kind: "unknown", evidence: "timeout" }), screenAddress: async () => ({ kind: "unknown", evidence: "timeout" }) };
    const said = await checkWithdrawAddress(deps({ screening: down }), ADA, { address: LEDGER });
    expect(said).toMatchObject({ kind: "rejected", code: "SCREENING_UNAVAILABLE", message: expect.stringMatching(/couldn't check this address right now/) });
    const no: ScreeningProvider = { manifest: { provider: "x", chains: [] }, screenPerson: async () => ({ kind: "unknown", evidence: "timeout" }), screenAddress: async () => ({ kind: "rejected", code: "X", message: "x" }) };
    expect(codeOf(await checkWithdrawAddress(deps({ screening: no }), ADA, { address: LEDGER }))).toBe("SCREENING_UNAVAILABLE");
    expect(await rows()).toEqual([]);
  });

  it("a stale or empty list's refusal promises no retry", async () => {
    for (const evidence of [SANCTIONS_LIST_EMPTY, SANCTIONS_LIST_STALE]) {
      const listDown: ScreeningProvider = { manifest: { provider: "x", chains: [] }, screenPerson: async () => ({ kind: "unknown", evidence: "x" }), screenAddress: async () => ({ kind: "unknown", evidence }) };
      const said = await checkWithdrawAddress(deps({ screening: listDown }), ADA, { address: LEDGER });
      expect(said).toEqual({ kind: "rejected", code: "SCREENING_UNAVAILABLE", message: "We can't check this right now. Nothing was saved." });
    }
    // An unknown from the unconfigured adapter keeps the Phase 4 copy.
    const said = await checkWithdrawAddress(deps({ screening: createUnconfiguredScreening() }), ADA, { address: LEDGER });
    expect(said).toEqual({ kind: "rejected", code: "SCREENING_UNAVAILABLE", message: "We couldn't check this address right now. Nothing was saved. Try again shortly." });
    expect(await rows()).toEqual([]);
  });

  it("a label over 40 characters or with control characters is VALIDATION", async () => {
    expect(codeOf(await checkWithdrawAddress(deps(), ADA, { address: LEDGER, label: "x".repeat(41) }))).toBe("VALIDATION");
    expect(codeOf(await checkWithdrawAddress(deps(), ADA, { address: LEDGER, label: "a‮b" }))).toBe("VALIDATION");
  });

  it("an address already saved is CONFLICT; checking a pending one again replaces it", async () => {
    const first = await check();
    const second = await check();
    expect((await rows()).map((x) => [x.id, x.state])).toEqual([
      [first, "removed"],
      [second, "pending"],
    ]);
    await addWithdrawAddress(deps(), ADA, { pendingId: second, code: await codeFor(second) });
    expect(codeOf(await checkWithdrawAddress(deps(), ADA, { address: LEDGER_LOWER }))).toBe("CONFLICT");
  });
});

describe("addWithdrawAddress", () => {
  it("activates the address with a 24-hour cooling-off and lists it, full address for the owner only", async () => {
    const id = await save();
    expect(await listWithdrawAddresses(deps(), ADA)).toEqual([
      { id, label: "My Ledger", address: LEDGER_LOWER, usableFrom: new Date(NOW.getTime() + DAY), coolingOff: true },
    ]);
    expect(await listWithdrawAddresses(deps(), BOB)).toEqual([]);
    clock.advance(DAY);
    expect((await listWithdrawAddresses(deps(), ADA))[0]?.coolingOff).toBe(false);
  });

  it("adding an address needs a code bound to that pending address", async () => {
    const p1 = await check(LEDGER);
    const p2 = await check(OTHER, "Cold");
    const c1 = await codeFor(p1);
    // A code for another pending address, or for another purpose with the same subject, does not add it.
    expect(codeOf(await addWithdrawAddress(deps(), ADA, { pendingId: p2, code: c1 }))).toBe("CODE_INVALID");
    const sendCode = await codeFor(p2, ADA, "ada@example.com", "send");
    expect(codeOf(await addWithdrawAddress(deps(), ADA, { pendingId: p2, code: sendCode }))).toBe("CODE_INVALID");
    expect((await rows()).find((x) => x.id === p2)?.state).toBe("pending");
    expect((await addWithdrawAddress(deps(), ADA, { pendingId: p1, code: c1 })).kind).toBe("ok");
    // A code is used once.
    expect(codeOf(await addWithdrawAddress(deps(), ADA, { pendingId: p1, code: c1 }))).not.toBe("ok");
  });

  it("an account frozen between the check and the code is refused as frozen, and nothing is added (141)", async () => {
    const pendingId = await check();
    const code = await codeFor(pendingId);
    await t.owner`update users set frozen_at = ${NOW} where id = ${ADA}`;
    expect(codeOf(await addWithdrawAddress(deps(), ADA, { pendingId, code }))).toBe("ACCOUNT_FROZEN");
    expect((await rows())[0]?.state).toBe("pending");
    expect(await t.owner`select 1 from outbox where topic = ${NOTIFY_SECURITY}`).toHaveLength(0);
  });

  it("a code for another user's pending address does not add it", async () => {
    const adaPending = await check();
    // Bob can ask for a code naming Ada's pending id, but the row is looked up as his: not found.
    const bobCode = await codeFor(adaPending, BOB, "bob@example.com");
    expect(codeOf(await addWithdrawAddress(deps(), BOB, { pendingId: adaPending, code: bobCode }))).toBe("NOT_FOUND");
    // And Bob's code is not Ada's.
    expect(codeOf(await addWithdrawAddress(deps(), ADA, { pendingId: adaPending, code: bobCode }))).toBe("CODE_INVALID");
    expect((await rows())[0]?.state).toBe("pending");
    expect(await t.owner`select 1 from outbox where topic = ${NOTIFY_SECURITY}`).toHaveLength(0);
  });

  it("an expired or no longer pending address is refused before the code is tried", async () => {
    const p = await check();
    const code = await codeFor(p);
    clock.advance(10 * 60_000);
    expect(codeOf(await addWithdrawAddress(deps(), ADA, { pendingId: p, code }))).toBe("CODE_EXPIRED");
    clock = new FixedClock(NOW);
    expect((await removeWithdrawAddress(deps(), ADA, p)).kind).toBe("ok");
    expect(codeOf(await addWithdrawAddress(deps(), ADA, { pendingId: p, code }))).toBe("NOT_FOUND");
    // The code was never spent: it was not even tried.
    expect(await t.owner`select 1 from step_up_codes where used_at is null and attempts = 0`).toHaveLength(1);
  });

  it("adding an address sends the security message, to email and SMS, naming no full address", async () => {
    const id = await save();
    const queued = await t.owner<{ key: string; payload: Record<string, unknown> }[]>`select key, payload from outbox where topic = ${NOTIFY_SECURITY} order by key`;
    expect(queued.map((q) => q.payload)).toEqual([
      { template: "withdraw_address_added", userId: ADA, addressId: id, channel: "email" },
      { template: "withdraw_address_added", userId: ADA, addressId: id, channel: "sms" },
    ]);
    expect(JSON.stringify(queued)).not.toContain(LEDGER_LOWER);
    expect(await withdrawAddressNotice(deps(), ADA, id)).toEqual({
      label: "My Ledger",
      address: "0x5a…eaed",
      usableFrom: new Date(NOW.getTime() + DAY).toISOString(),
    });
    expect(await withdrawAddressNotice(deps(), BOB, id)).toBeNull();
  });

  it("re-adding a removed address starts a new cooling-off period", async () => {
    const first = await save();
    clock.advance(2 * DAY);
    expect((await removeWithdrawAddress(deps(), ADA, first)).kind).toBe("ok");
    const again = await save();
    expect(again).not.toBe(first);
    expect(await listWithdrawAddresses(deps(), ADA)).toEqual([
      { id: again, label: "My Ledger", address: LEDGER_LOWER, usableFrom: new Date(NOW.getTime() + 3 * DAY), coolingOff: true },
    ]);
  });
});

describe("removeWithdrawAddress", () => {
  it("is owner-scoped: another user's id is NOT_FOUND and nothing changes", async () => {
    const id = await save();
    expect(codeOf(await removeWithdrawAddress(deps(), BOB, id))).toBe("NOT_FOUND");
    expect(codeOf(await removeWithdrawAddress(deps(), ADA, "nonsense"))).toBe("NOT_FOUND");
    expect(await listWithdrawAddresses(deps(), ADA)).toHaveLength(1);
    expect((await removeWithdrawAddress(deps(), ADA, id)).kind).toBe("ok");
    expect(await listWithdrawAddresses(deps(), ADA)).toEqual([]);
    expect(await t.owner`select 1 from withdraw_addresses where id = ${id} and state = 'removed' and removed_at is not null`).toHaveLength(1);
  });
});
