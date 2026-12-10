import { FixedClock } from "@settle/fakes";
import { usd } from "@settle/contracts";
import { depositEntry, holder } from "@settle/domain";
import { useTestDb } from "@settle/persistence/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { getIntentStatus, getMe, getPrivacy, getPublicProfile, setPrivacy, usernameAvailable } from "./profile.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";

async function seed(): Promise<void> {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values ('feature_flags', 1, ${t.owner.json({ payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true })}, '1970-01-01', 'seed', 'test')`;
  await t.owner`insert into users (id, username, display_name, wallet_status, created_at)
    values (${ADA}, 'ada', 'Ada Okonkwo', 'ready', '2026-03-15T23:59:59Z')`;
  await t.owner`insert into ledger_accounts (key, kind, normal_side) values (${`user:${ADA}:available`}, 'user_available', 'credit')`;
}

/** A credited deposit (with its journal entry) and its receipt, for the user. */
async function receipt(tag: string, amount: bigint): Promise<void> {
  const i = ++seq;
  const txHash = `0x${tag.repeat(64)}`;
  await t.uow.run(async (r) => {
    await r.ledger.ensureAccount(holder("fake", "a1", "USDC"), "holder");
    await r.deposits.insertDeposit({
      id: `0192f0a0-0000-7000-8000-0000000001${String(i).padStart(2, "0")}`,
      chain: "base",
      txHash,
      logIndex: 0,
      userId: ADA,
      toAddress: "0xab12ab12ab12ab12ab12ab12ab12ab12ab12ab12",
      tokenContract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      asset: "USDC",
      rawAmount: amount,
      amount: usd(amount),
      status: "credited",
      entryKey: `deposit:base:${txHash}:0`,
      createdAt: new Date(),
    });
    await r.ledger.post(depositEntry({ userId: ADA, provider: "fake", providerAccountId: "a1", asset: "USDC", chain: "base", txHash, logIndex: 0, amount: usd(amount) }));
    await r.deposits.insertReceipt({
      id: `0192f0a0-0000-7000-8000-0000000002${String(i).padStart(2, "0")}`,
      serial: `STL-${String(i).padStart(4, "0")}-0000`,
      depositId: `0192f0a0-0000-7000-8000-0000000001${String(i).padStart(2, "0")}`,
      userId: ADA,
      linkId: null,
      intentId: null,
      payerName: null,
      amount: usd(amount),
      createdAt: new Date(),
    });
  });
}
let seq = 0;
beforeEach(() => {
  seq = 0;
});

describe("profile queries", () => {
  it("getMe returns the profile and the ledger balance", async () => {
    await seed();
    const deps = { uow: t.uow, clock: new FixedClock(new Date("2026-11-19T10:00:00Z")) };
    expect(await getMe(deps, ADA)).toEqual({
      username: "ada",
      displayName: "Ada Okonkwo",
      tier: 1,
      walletStatus: "ready",
      balance: 0n,
      canWithdraw: false,
      frozen: false,
      locked: false,
      moneyOutLockedUntil: null,
      paused: { sends: false, payouts: false },
    });
    expect(await getMe(deps, "0192f0a0-0000-7000-8000-0000000000ff")).toBeNull();
  });
  it("getMe reports a freeze, a lock and the paused switches as the gates decide them", async () => {
    await seed();
    const now = new Date("2026-11-19T10:00:00Z");
    const deps = { uow: t.uow, clock: new FixedClock(now) };
    const until = new Date("2026-11-20T10:00:00Z");
    await t.owner`update users set money_out_locked_until = ${until} where id = ${ADA}`;
    expect(await getMe(deps, ADA)).toMatchObject({ frozen: false, locked: true, moneyOutLockedUntil: until });
    // 'infinity' is a valid timestamptz that no JavaScript Date can hold: locked, with no unlock time.
    await t.owner`update users set money_out_locked_until = 'infinity' where id = ${ADA}`;
    expect(await getMe(deps, ADA)).toMatchObject({ frozen: false, locked: true, moneyOutLockedUntil: null });
    // A freeze wins over a lock.
    await t.owner`update users set frozen_at = ${now} where id = ${ADA}`;
    expect(await getMe(deps, ADA)).toMatchObject({ frozen: true, locked: false, moneyOutLockedUntil: null });
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      select 'feature_flags', 10, value || ${t.owner.json({ sendsPaused: true, payoutsPaused: true })}::jsonb, '2026-01-01', 'seed', 'test'
      from config_versions where kind = 'feature_flags' and version = 1`;
    expect((await getMe(deps, ADA))?.paused).toEqual({ sends: true, payouts: true });
  });
  it("canWithdraw needs Tier 2 and the withdrawals flag together", async () => {
    await seed();
    const deps = { uow: t.uow, clock: new FixedClock(new Date("2026-11-19T10:00:00Z")) };
    const flags = async (version: number, on: boolean) =>
      t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
        select 'feature_flags', ${version}, value || ${t.owner.json({ withdrawalsEnabled: on })}::jsonb, '2026-01-01', 'seed', 'test'
        from config_versions where kind = 'feature_flags' and version = 1`;
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    expect((await getMe(deps, ADA))?.canWithdraw).toBe(false); // tier 2, flag off
    await flags(10, true);
    expect((await getMe(deps, ADA))?.canWithdraw).toBe(true);
    await t.owner`update users set tier = 1 where id = ${ADA}`;
    expect((await getMe(deps, ADA))?.canWithdraw).toBe(false); // flag on, tier 1
  });
  it("getPublicProfile exposes the trust signals; member-since is the Lagos month", async () => {
    await seed();
    // 23:59:59Z on 15 Mar is still March in Lagos (UTC+1).
    expect(await getPublicProfile({ uow: t.uow }, "ADA")).toEqual({ username: "ada", displayName: "Ada Okonkwo", verifiedBank: false, identityVerified: false, memberSince: "2026-03", paymentsReceived: 0 });
    expect(await getPublicProfile({ uow: t.uow }, "nobody")).toBeNull();
    expect(await getPublicProfile({ uow: t.uow }, "a b")).toBeNull();
    await t.owner`update users set created_at = '2026-03-31T23:30:00Z' where id = ${ADA}`;
    expect((await getPublicProfile({ uow: t.uow }, "ada"))?.memberSince).toBe("2026-04");
  });
  it("paymentsReceived counts receipts on credited deposits, not dust", async () => {
    await seed();
    await receipt("a", 5_000_000n);
    await receipt("b", 12_000_000n);
    await receipt("c", 9_000n); // below a cent: never a receipt in practice, and never counted
    expect((await getPublicProfile({ uow: t.uow }, "ada"))?.paymentsReceived).toBe(2);
  });
  it("hiding member-since and payments-received removes them from the public profile", async () => {
    await seed();
    await receipt("a", 5_000_000n);
    expect(await getPrivacy({ uow: t.uow }, ADA)).toEqual({ showMemberSince: true, showPaymentsReceived: true });
    expect(await setPrivacy({ uow: t.uow }, ADA, { showMemberSince: false })).toEqual({ showMemberSince: false, showPaymentsReceived: true });
    expect(await getPublicProfile({ uow: t.uow }, "ada")).toMatchObject({ memberSince: null, paymentsReceived: 1 });
    await setPrivacy({ uow: t.uow }, ADA, { showPaymentsReceived: false });
    expect(await getPublicProfile({ uow: t.uow }, "ada")).toEqual({ username: "ada", displayName: "Ada Okonkwo", verifiedBank: false, identityVerified: false, memberSince: null, paymentsReceived: null });
    // Turning one back on leaves the other alone; an empty change changes nothing.
    expect(await setPrivacy({ uow: t.uow }, ADA, { showMemberSince: true })).toEqual({ showMemberSince: true, showPaymentsReceived: false });
    expect(await setPrivacy({ uow: t.uow }, ADA, {})).toEqual({ showMemberSince: true, showPaymentsReceived: false });
  });
  it("the public profile never contains the bank name, contact or balance", async () => {
    await seed();
    await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada.secret@example.com', ${ADA}), ('phone', '+2348031234567', ${ADA})`;
    await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA OKONKWO", verified: true, now: new Date() }));
    await receipt("a", 5_000_000n);
    const p = await getPublicProfile({ uow: t.uow }, "ada");
    expect(p?.verifiedBank).toBe(true);
    const json = JSON.stringify(p);
    for (const secret of ["058", "GTBank", "Guaranty", "ada.secret", "2348031234567", "0123456789", "6789", "balance", "bank_name", "bankName", "5000000"]) {
      expect(json).not.toContain(secret);
    }
    expect(Object.keys(p ?? {}).sort()).toEqual(["displayName", "identityVerified", "memberSince", "paymentsReceived", "username", "verifiedBank"]);
  });
  it("identityVerified is true from Tier 2, and the tier number itself is never part of the profile", async () => {
    await seed();
    const shown = async () => (await getPublicProfile({ uow: t.uow }, "ada"))?.identityVerified;
    expect(await shown()).toBe(false);
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    expect(await shown()).toBe(true);
    await t.owner`update users set tier = 3 where id = ${ADA}`;
    expect(await shown()).toBe(true);
    expect(Object.keys((await getPublicProfile({ uow: t.uow }, "ada")) ?? {})).not.toContain("tier");
  });
  it("an unverified bank account does not make a user verified", async () => {
    await seed();
    await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "X", verified: false, now: new Date() }));
    expect((await getPublicProfile({ uow: t.uow }, "ada"))?.verifiedBank).toBe(false);
  });
  it("usernameAvailable is false for taken, reserved and malformed names", async () => {
    await seed();
    const a = (u: string) => usernameAvailable({ uow: t.uow }, u);
    expect([await a("ada"), await a("admin"), await a("x"), await a("zed")]).toEqual([false, false, false, true]);
  });
  it("getIntentStatus is null for an unknown or malformed id", async () => {
    expect(await getIntentStatus({ uow: t.uow }, "nope")).toBeNull();
    expect(await getIntentStatus({ uow: t.uow }, "0192f0a0-0000-7000-8000-0000000000ff")).toBeNull();
  });
});
