import { parseUsd, type RiskSettings, type Usd } from "@settle/contracts";
import { transferCompleteEntry, holder, type TransferEvent } from "@settle/domain";
import type { ChainObserver, Logger, ObservedTransfer, Repos, TransferCursor, TransferPatch, TransferRecord, TxReceipt, UnitOfWork } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { applyTransferTransition, type TransferAlert, type TransferResolveDeps } from "./applyTransition.js";
import { completeTransfer } from "./complete.js";
import { resolveTransfers, resolveUnknownTransfer } from "./resolve.js";

/**
 * The transfer resolution logic against an in-memory world: no database, so these run without Postgres. A
 * `uow.run` that throws restores the transfer and the postings as they were, like a rolled-back transaction.
 */

const ID = "0192f0a0-0000-7000-8000-0000000000f1";
const OTHER = "0192f0a0-0000-7000-8000-0000000000f2";
const USER = "0192f0a0-0000-7000-8000-000000000001";
const NOW = new Date("2026-11-19T10:00:00Z");
const FROM = "0x1200000000000000000000000000000000aaab34";
const TO = "0xb0b0000000000000000000000000000000000b0b";
const HASH = `0x${"1".repeat(64)}`;
const HOLDER = holder("fake", "acct-ada", "USDC");
const RISK = {
  driftToleranceBps: 50,
  quoteTtlSeconds: 60,
  depositGraceSeconds: 1800,
  fundingStaleSeconds: 120,
  slowNoticeSeconds: 120,
  minCashoutUsd: "1.00",
  sendFeeBufferBps: 15000,
  sendFeeMinUsd: "0.10",
  minSendUsd: "1.00",
  sendStaleSeconds: 120,
  sendResolveSeconds: 86400,
  withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20,
} as unknown as RiskSettings;

function transfer(over: Partial<TransferRecord> = {}): TransferRecord {
  return {
    id: ID,
    userId: USER,
    serial: "SETL-7K2Q",
    quoteId: "0192f0a0-0000-7000-8000-0000000000a1",
    kind: "send",
    recipientUserId: "0192f0a0-0000-7000-8000-000000000002",
    withdrawAddressId: null,
    toAddress: TO,
    amountUsd: parseUsd("50"),
    bufferUsd: parseUsd("0.10"),
    linkId: null,
    note: null,
    createdAt: NOW,
    state: "send_unknown",
    stateVersion: 3,
    fromBlock: 100n,
    txHash: null,
    providerRef: null,
    reportedFeeUsd: null,
    actualFeeUsd: null,
    failureReason: null,
    reviewFlaggedAt: null,
    sendingAt: NOW,
    sentAt: null,
    completedAt: null,
    scanCursorBlock: null,
    unseenAt: null,
    updatedAt: NOW,
    ...over,
  };
}

/** `failAdvance`: the next advances throw (the transaction rolls back). `loseAdvance`: they lose the version race. */
type World = { t: TransferRecord; posts: unknown[]; holders: Map<string, string>; failAdvance: number; loseAdvance: number };

function repos(w: World): Repos {
  return {
    transfers: {
      get: async (id: string) => (id === w.t.id ? { ...w.t } : null),
      advance: async (id: string, version: number, patch: TransferPatch) => {
        if (w.failAdvance > 0) {
          w.failAdvance -= 1;
          throw new Error("database went away");
        }
        if (w.loseAdvance > 0) {
          w.loseAdvance -= 1;
          return false;
        }
        if (id !== w.t.id || version !== w.t.stateVersion) return false;
        const set = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
        w.t = { ...w.t, ...set, stateVersion: w.t.stateVersion + 1 };
        return true;
      },
      holderOfHash: async (h: string) => w.holders.get(h) ?? (w.t.txHash === h ? w.t.id : null),
      setScanCursor: async (id: string, block: bigint) => {
        if (id === w.t.id && (w.t.scanCursorBlock === null || w.t.scanCursorBlock < block)) w.t = { ...w.t, scanCursorBlock: block };
      },
      getQuote: async () => ({ riskVersion: 1 }),
      listActive: async (states: readonly string[]) => (states.includes(w.t.state) ? [{ ...w.t }] : []),
    },
    config: { atVersion: async () => ({ value: RISK }) },
    links: { walletAddresses: async () => [{ chain: "base", address: FROM }] },
    deposits: {
      ownersOf: async () => [{ userId: USER, provider: "fake", providerAccountId: "acct-ada", address: FROM }],
      lockTx: async () => {},
      depositByTx: async () => null,
      listUnlinkedSettleDeposits: async () => [],
    },
    outbox: { enqueue: async () => {} },
    ledger: {
      ensureAccount: async () => {},
      post: async (e: unknown) => void w.posts.push(e),
    },
  } as unknown as Repos;
}

function uowOf(w: World): UnitOfWork {
  return {
    run: async (fn) => {
      const saved = { t: w.t, posts: w.posts.length };
      try {
        return await fn(repos(w));
      } catch (e) {
        w.t = saved.t;
        w.posts.length = saved.posts;
        throw e;
      }
    },
  };
}

const observed = (o: Partial<ObservedTransfer> = {}): ObservedTransfer => ({
  chain: "base",
  txHash: HASH,
  logIndex: 0,
  tokenContract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  asset: "USDC",
  from: FROM,
  to: TO,
  rawAmount: 50_000_000n,
  amount: parseUsd("50"),
  blockNumber: 105n,
  confirmations: 1_000,
  ...o,
});

const unknown = { kind: "unknown" as const, evidence: "rpc down" };

/** A chain whose scans read at most 10 000 blocks at a time, up to `head`. */
function chainOf(transfers: ObservedTransfer[], head: bigint, over: Partial<ChainObserver> = {}): ChainObserver {
  return {
    head: async () => ({ kind: "ok", value: head }),
    transfersTo: async (_c, _a, from) => {
      const to = from + 9_999n < head ? from + 9_999n : head;
      return { kind: "ok", value: { transfers: transfers.filter((x) => x.blockNumber >= from && x.blockNumber <= to), scannedTo: to } };
    },
    txReceipt: async () => ({ kind: "ok", value: "not_found" }),
    transfersInTx: async () => ({ kind: "ok", value: "not_found" }),
    tokenBalances: async () => ({ kind: "ok", value: [] }),
    ...over,
  };
}

let world: World;
let logs: Array<{ level: string; event: string } & Record<string, unknown>>;
let captured: Array<{ message: string; ctx: Record<string, unknown> }>;
const log: Logger = {
  info: (event, fields) => void logs.push({ level: "info", event, ...fields }),
  warn: (event, fields) => void logs.push({ level: "warn", event, ...fields }),
  error: (event, fields) => void logs.push({ level: "error", event, ...fields }),
  child: () => log,
};
const random = { bytes: (n: number) => new Uint8Array(n), digits: (n: number) => "0".repeat(n) };

const deps = (observer: ChainObserver): TransferResolveDeps => ({
  uow: uowOf(world),
  clock: { now: () => NOW },
  log,
  reporter: { capture: (e: unknown, ctx?: Record<string, unknown>) => void captured.push({ message: e instanceof Error ? e.message : String(e), ctx: ctx ?? {} }), message: () => {} },
  random,
  observer,
});

beforeEach(() => {
  world = { t: transfer(), posts: [], holders: new Map(), failAdvance: 0, loseAdvance: 0 };
  logs = [];
  captured = [];
});

describe("the evidence scan never stores its cursor past evidence it has not applied (item 1)", () => {
  it("a candidate found in a pass whose apply throws is found and applied on the next pass", async () => {
    const chain = chainOf([observed({ blockNumber: 105n })], 250_000n);
    world.failAdvance = 1;
    await expect(resolveUnknownTransfer(deps(chain), { ...world.t })).rejects.toThrow("database went away");
    expect(world.t.state).toBe("send_unknown");
    // Not past the candidate: the next pass's rescan (cursor - 12) still covers block 105.
    expect((world.t.scanCursorBlock ?? 0n) - 12n).toBeLessThanOrEqual(105n);
    expect(await resolveUnknownTransfer(deps(chain), { ...world.t })).toBe("applied");
    expect(world.t.state).toBe("sent");
    expect(world.t.txHash).toBe(HASH);
  });

  it("a candidate whose apply loses a race is not skipped by the cursor", async () => {
    const chain = chainOf([observed({ blockNumber: 105n })], 250_000n);
    world.loseAdvance = 1; // someone else moved the row between the read and the advance
    expect(await resolveUnknownTransfer(deps(chain), { ...world.t })).toBe("conflict");
    expect((world.t.scanCursorBlock ?? 0n) - 12n).toBeLessThanOrEqual(105n);
    expect(await resolveUnknownTransfer(deps(chain), { ...world.t })).toBe("applied");
  });

  it("with no candidate the cursor advances chunk by chunk", async () => {
    const chain = chainOf([], 250_000n);
    expect(await resolveUnknownTransfer(deps(chain), { ...world.t })).toBe("unchanged");
    expect(world.t.scanCursorBlock).toBe(100n + 5n * 10_000n - 1n);
  });

  it("a candidate another transfer holds does not pin the cursor", async () => {
    world.holders.set(HASH, OTHER);
    const chain = chainOf([observed({ blockNumber: 105n })], 250_000n);
    expect(await resolveUnknownTransfer(deps(chain), { ...world.t })).toBe("unchanged");
    expect(world.t.state).toBe("send_unknown");
    expect(world.t.scanCursorBlock).toBe(100n + 5n * 10_000n - 1n);
  });

  it("a candidate still confirming pins the cursor until it is confirmed", async () => {
    const chain = chainOf([observed({ blockNumber: 105n, confirmations: 3 })], 250_000n);
    expect(await resolveUnknownTransfer(deps(chain), { ...world.t })).toBe("unchanged");
    expect((world.t.scanCursorBlock ?? 0n) - 12n).toBeLessThanOrEqual(105n);
  });
});

describe("entering needs_review always alerts (item 2)", () => {
  const apply = (t: TransferRecord, e: TransferEvent, alerts: TransferAlert[]) => applyTransferTransition(repos(world), t, e, { now: NOW, alerts, random });

  it("a sent transfer already flagged (tx not found) that then misses its principal alerts again", async () => {
    world.t = transfer({ state: "sent", txHash: HASH, sentAt: NOW, reviewFlaggedAt: new Date("2026-11-18T10:00:00Z") });
    const alerts: TransferAlert[] = [];
    expect((await apply({ ...world.t }, { t: "principal_missing" }, alerts)).next).toBe("needs_review");
    expect(alerts).toEqual([{ transferId: ID, serial: "SETL-7K2Q" }]);
    expect(world.t.reviewFlaggedAt).toEqual(NOW);
  });

  it("a send_unseen (already flagged) given a late ok answer alerts as it enters needs_review", async () => {
    world.t = transfer({ state: "send_unseen", reviewFlaggedAt: new Date("2026-11-18T10:00:00Z"), unseenAt: new Date("2026-11-18T10:00:00Z") });
    const alerts: TransferAlert[] = [];
    expect((await apply({ ...world.t }, { t: "transfer_ok", txHash: HASH }, alerts)).next).toBe("needs_review");
    expect(alerts).toEqual([{ transferId: ID, serial: "SETL-7K2Q" }]);
  });

  it("more money evidence on a needs_review transfer already raised stays quiet", async () => {
    world.t = transfer({ state: "needs_review", reviewFlaggedAt: NOW });
    const alerts: TransferAlert[] = [];
    expect((await apply({ ...world.t }, { t: "chain_seen", txHash: HASH }, alerts)).result).toBe("unchanged");
    expect(alerts).toEqual([]);
  });
});

describe("an absorbed network fee is watched (item 3)", () => {
  const sent = () => transfer({ state: "sent", txHash: HASH, sentAt: NOW });
  const complete = async (fee: string) => {
    world.t = sent();
    const alerts: TransferAlert[] = [];
    const a = await applyTransferTransition(repos(world), { ...world.t }, { t: "fee_measured", feeUsd: parseUsd(fee) }, { now: NOW, alerts, random });
    return { a, alerts };
  };
  const expectedPosting = (fee: string) =>
    transferCompleteEntry({ transferId: ID, userId: USER, holderKey: HOLDER, buffer: parseUsd("0.10"), actualFee: parseUsd(fee) as Usd });

  it("no excess: no alert, no flag", async () => {
    const { a, alerts } = await complete("0.10");
    expect(a.next).toBe("completed");
    expect(alerts).toEqual([]);
    expect(world.t.reviewFlaggedAt).toBeNull();
    expect(world.posts).toEqual([expectedPosting("0.10")]);
  });

  it("a small excess alerts, without a review flag", async () => {
    const { a, alerts } = await complete("0.25");
    expect(a.next).toBe("completed");
    expect(alerts).toEqual([{ transferId: ID, serial: "SETL-7K2Q", kind: "fee_absorbed" }]);
    expect(world.t.reviewFlaggedAt).toBeNull();
    expect(world.posts).toEqual([expectedPosting("0.25")]);
  });

  it("an excess of exactly max(10 x buffer, $1.00) alerts without a flag", async () => {
    const { alerts } = await complete("1.10"); // excess 1.00 = max(1.00, 1.00)
    expect(alerts).toEqual([{ transferId: ID, serial: "SETL-7K2Q", kind: "fee_absorbed" }]);
    expect(world.t.reviewFlaggedAt).toBeNull();
  });

  it("a large excess alerts and raises the review flag; the state and the posting are unchanged", async () => {
    const { a, alerts } = await complete("2.00");
    expect(a.next).toBe("completed");
    expect(world.t.state).toBe("completed");
    expect(alerts).toEqual([
      { transferId: ID, serial: "SETL-7K2Q", kind: "fee_absorbed" },
      { transferId: ID, serial: "SETL-7K2Q" },
    ]);
    expect(world.t.reviewFlaggedAt).toEqual(NOW);
    expect(world.posts).toEqual([expectedPosting("2.00")]);
  });

  it("the poll logs the absorbed fee at error level and alerts with ids and serial only", async () => {
    world.t = sent();
    const chain = chainOf([], 1_000n, {
      txReceipt: async (): Promise<{ kind: "ok"; value: TxReceipt }> => ({ kind: "ok", value: { blockNumber: 500n, confirmations: 100, status: "success" } }),
      transfersInTx: async () => ({
        kind: "ok",
        value: [observed({ blockNumber: 500n }), observed({ blockNumber: 500n, logIndex: 1, to: "0x4444444444444444444444444444444444444444", rawAmount: 250_000n, amount: parseUsd("0.25") })],
      }),
    });
    expect(await completeTransfer(deps(chain), { ...world.t })).toBe("applied");
    expect(world.t.state).toBe("completed");
    const line = logs.find((l) => l.event === "transfer.fee_absorbed");
    expect(line).toEqual({ level: "error", event: "transfer.fee_absorbed", transferId: ID, serial: "SETL-7K2Q" });
    expect(captured).toEqual([{ message: "transfer network fee absorbed", ctx: { transferId: ID, serial: "SETL-7K2Q" } }]);
    expect(JSON.stringify(logs)).not.toContain(FROM.slice(2, 12));
    expect(JSON.stringify(logs)).not.toContain(TO.slice(2, 12));
  });
});

describe("a chain read failure is reported, not swallowed (item 12)", () => {
  const poll = (chain: ChainObserver) => resolveTransfers(deps(chain), { limit: 10, cursors: new Map<string, TransferCursor>() });

  it("a sent transfer whose receipt cannot be read: warn with the id, and the pass reports failure", async () => {
    world.t = transfer({ state: "sent", txHash: HASH, sentAt: NOW });
    const chain = chainOf([], 1_000n, { txReceipt: async () => unknown });
    expect(await completeTransfer(deps(chain), { ...world.t })).toBe("unreadable");
    expect(logs).toContainEqual(expect.objectContaining({ level: "warn", event: "transfer.complete", transferId: ID, serial: "SETL-7K2Q", outcome: "chain_unreadable" }));
    expect(await poll(chain)).toBe(false);
    expect(world.t.state).toBe("sent");
  });

  it("a sent transfer whose logs cannot be read: the same", async () => {
    world.t = transfer({ state: "sent", txHash: HASH, sentAt: NOW });
    const chain = chainOf([], 1_000n, {
      txReceipt: async () => ({ kind: "ok", value: { blockNumber: 500n, confirmations: 100, status: "success" } }),
      transfersInTx: async () => unknown,
    });
    expect(await completeTransfer(deps(chain), { ...world.t })).toBe("unreadable");
    expect(await poll(chain)).toBe(false);
  });

  it("an unknown transfer whose scan cannot read the chain: warn with the id, and the pass reports failure", async () => {
    const chain = chainOf([], 1_000n, { head: async () => unknown });
    expect(await resolveUnknownTransfer(deps(chain), { ...world.t })).toBe("unreadable");
    expect(logs).toContainEqual(expect.objectContaining({ level: "warn", event: "transfer.resolve", transferId: ID, serial: "SETL-7K2Q", outcome: "chain_unreadable" }));
    expect(await poll(chain)).toBe(false);
  });

  it("a pass whose chain reads all succeed reports success", async () => {
    expect(await poll(chainOf([], 1_000n))).toBe(true);
  });
});
