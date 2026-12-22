import { newId, ngn, parseUsd, usd } from "@settle/contracts";
import { depositEntry, holder, payoutReserveEntry, userAvailable, userReserved } from "@settle/domain";
import { FixedClock } from "@settle/fakes";
import { pushKeys, pushOn, useTestDb } from "@settle/persistence/testing";
import type { ErrorReporter, Logger, PayoutRecord } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { applyTransition, payoutTx, type TransitionContext } from "./applyTransition.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const ADDRESS = "0x00000000000000000000000000000000000000a1";
const NOW = new Date("2026-11-19T10:00:00Z");
let payoutId = "";

const logs: Array<{ event: string } & Record<string, unknown>> = [];
const captured: Array<Record<string, unknown> | undefined> = [];
const log: Logger = {
  info: (event, f) => void logs.push({ event, ...f }),
  warn: (event, f) => void logs.push({ event, ...f }),
  error: (event, f) => void logs.push({ event, ...f }),
  child: () => log,
};
const reporter: ErrorReporter = { capture: (_e, ctx) => void captured.push(ctx), message: () => {} };
const ctx = (over: Partial<TransitionContext> = {}): TransitionContext => ({ now: new FixedClock(NOW).now(), alerts: [], ...over });
const deps = () => ({ uow: t.uow, log, reporter });

beforeEach(async () => {
  logs.length = 0;
  captured.length = 0;
  payoutId = newId();
  const amount = parseUsd("50.00");
  await t.uow.run(async (r) => {
    await r.accounts.insertUser({ id: ADA, username: "ada", displayName: "Ada", now: NOW });
    await r.accounts.insertWallet({ userId: ADA, provider: "fake", providerAccountId: "acct-ada", addresses: [{ chain: "base", address: ADDRESS }], now: NOW });
    await r.ledger.ensureAccount(holder("fake", "acct-ada", "USDC"), "holder");
    await r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA", verified: true, now: NOW });
    await r.ledger.ensureAccount(userAvailable(ADA), "user_available");
    await r.ledger.post(depositEntry({ userId: ADA, provider: "fake", providerAccountId: "acct-ada", asset: "USDC", chain: "base", txHash: `0x${"b".repeat(64)}`, logIndex: 0, amount: parseUsd("100") }));
  });
  const [bank] = await t.owner<{ id: string }[]>`select id from bank_accounts where user_id = ${ADA}`;
  const quoteId = newId();
  const v = { feeVersion: 1, riskVersion: 1, limitsVersion: 1 };
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values ('risk_settings', 1, ${t.owner.json({ driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 })}, '1970-01-01', 'seed', 'test')`;
  await t.uow.run(async (r) => {
    await r.payouts.insertQuote({
      id: quoteId, userId: ADA, bankAccountId: bank?.id ?? "", amountUsd: amount, feeBps: 80, feeUsd: usd(400_000n), providerRate: "1416.74", effectiveRate: "1416.74",
      ngnGrossKobo: ngn(7_027_030n), feeNgnKobo: ngn(0n), ngnNetKobo: ngn(7_027_030n), expiresAt: NOW, providerExpiresAt: NOW, createdAt: NOW, ...v,
    });
    await r.payouts.insert({
      id: payoutId, userId: ADA, serial: "STL-TEST-0001", quoteId, bankAccountId: bank?.id ?? "", bankLabel: "GTBank ···6789", amountUsd: amount, feeUsd: usd(400_000n),
      feeBps: 80, ngnNetKobo: ngn(7_027_030n), effectiveRate: "1416.74", fundingMode: "deposit_address", createdAt: NOW, ...v,
    });
    await r.ledger.ensureAccount(userReserved(ADA), "user_reserved");
    await r.ledger.post(payoutReserveEntry({ payoutId, userId: ADA, amount }));
  });
});

const read = async (): Promise<PayoutRecord> => {
  const p = await t.uow.run((r) => r.payouts.get(payoutId));
  if (!p) throw new Error("no payout");
  return p;
};
const kinds = async () => (await t.owner<{ kind: string }[]>`select kind from journal_entries where idempotency_key like ${`payout:${payoutId}:%`} order by kind`).map((r) => r.kind);
const outbox = async () => (await t.owner<{ topic: string; key: string }[]>`select topic, key from outbox order by topic, key`).map((r) => `${r.topic} ${r.key}`);
const events = async () => (await t.owner<{ n: number }[]>`select count(*)::int as n from payout_events where payout_id = ${payoutId}`)[0]?.n;

describe("applyTransition", () => {
  it("queues a push with the cash-out email, for someone with push on", async () => {
    await pushOn(t, ADA);
    const p = await read();
    await t.uow.run((r) => applyTransition(r, p, { t: "initiated", mode: "deposit_address", driftOk: false }, ctx({ patch: { failureReason: "drift" } })));
    expect(await pushKeys(t)).toEqual([`cashout_returned:${payoutId}:release`]);
    expect(await outbox()).toEqual([`notify.cashout ${payoutId}:returned:release`, `notify.push cashout_returned:${payoutId}:release`]);
  });

  it("moves the payout and runs its effects in the caller's transaction, stamped with the context's time", async () => {
    const p = await read();
    const a = await t.uow.run((r) => applyTransition(r, p, { t: "initiated", mode: "deposit_address", driftOk: false }, ctx({ patch: { failureReason: "drift" } })));
    expect(a).toEqual({ result: "applied", next: "failed", effects: ["post_release", "notify_returned"] });
    expect(await read()).toMatchObject({ state: "failed", stateVersion: 1, failureReason: "drift", updatedAt: NOW });
    expect(await kinds()).toEqual(["payout_release", "payout_reserve"]);
    expect(await outbox()).toEqual([`notify.cashout ${payoutId}:returned:release`]);
    const [event] = await t.owner<{ at: Date; event: unknown }[]>`select at, event from payout_events where to_state = 'failed'`;
    expect(event).toEqual({ at: NOW, event: { t: "initiated", mode: "deposit_address", driftOk: false } });
  });

  it("a lost race writes nothing: no state change, no posting, no message", async () => {
    const p = await read();
    await t.uow.run((r) => applyTransition(r, p, { t: "initiated", mode: "deposit_address", driftOk: true }, ctx()));
    // `p` is now one version behind.
    const a = await t.uow.run((r) => applyTransition(r, p, { t: "initiated", mode: "deposit_address", driftOk: false }, ctx()));
    expect(a.result).toBe("conflict");
    expect((await read()).state).toBe("initiated");
    expect(await kinds()).toEqual(["payout_reserve"]);
    expect(await outbox()).toEqual([`payout.fund ${payoutId}`]);
  });

  it("everything rolls back with the caller's transaction", async () => {
    const p = await read();
    await expect(
      t.uow.run(async (r) => {
        await applyTransition(r, p, { t: "initiate_rejected" }, ctx());
        throw new Error("caller failed after the transition");
      }),
    ).rejects.toThrow("caller failed");
    expect((await read()).state).toBe("reserved");
    expect(await kinds()).toEqual(["payout_reserve"]);
    expect(await outbox()).toEqual([]);
  });

  it("a transition that changes nothing writes nothing", async () => {
    const p = await read();
    const before = await events();
    expect(await t.uow.run((r) => applyTransition(r, p, { t: "funding_stale" }, ctx()))).toEqual({ result: "unchanged", next: "reserved", effects: [] });
    expect(await events()).toBe(before);
    expect((await read()).stateVersion).toBe(0);
  });

  it("flag_review alerts after the commit, with the payout id only", async () => {
    const p = await read();
    const seenInside: number[] = [];
    await payoutTx(deps(), async (r, alerts) => {
      await applyTransition(r, p, { t: "initiate_review" }, ctx({ alerts }));
      seenInside.push(logs.length + captured.length);
    });
    expect(seenInside).toEqual([0]); // nothing raised while the transaction was open
    expect((await read()).state).toBe("needs_review");
    expect(logs).toEqual([{ event: "payout.needs_review", payoutId }]);
    expect(captured).toEqual([{ payoutId }]);
    expect(await kinds()).toEqual(["payout_reserve"]);
  });

  it("a flag_review whose transaction rolls back raises no alert", async () => {
    const p = await read();
    await expect(
      payoutTx(deps(), async (r, alerts) => {
        await applyTransition(r, p, { t: "initiate_review" }, ctx({ alerts }));
        throw new Error("rolled back after the transition");
      }),
    ).rejects.toThrow("rolled back");
    expect((await read()).state).toBe("reserved");
    expect(logs).toEqual([]);
    expect(captured).toEqual([]);
  });

  it("post_late_sent takes the released amount back from available into the holder, once", async () => {
    const p = await read();
    await t.uow.run((r) => applyTransition(r, p, { t: "initiate_rejected" }, ctx()));
    const failed = await read();
    const alerts: string[] = [];
    const a = await t.uow.run((r) => applyTransition(r, failed, { t: "late_transfer_seen" }, ctx({ alerts })));
    expect(a).toEqual({ result: "applied", next: "returning", effects: ["post_late_sent", "flag_review"] });
    expect(alerts).toEqual([payoutId]);
    expect(await kinds()).toEqual(["payout_late_sent", "payout_release", "payout_reserve"]);
    const balance = await t.uow.run((r) => r.ledger.balance(userAvailable(ADA)));
    expect(balance).toBe(parseUsd("50")); // 100 - 50 reserved + 50 released - 50 left late
    // A repeat on the moved payout is a no-op.
    expect((await t.uow.run(async (r) => applyTransition(r, await read(), { t: "late_transfer_seen" }, ctx()))).result).toBe("unchanged");
  });
});
