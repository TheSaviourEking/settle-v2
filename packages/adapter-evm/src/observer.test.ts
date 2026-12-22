import { usd, type Usd } from "@settle/contracts";
import { describeChainObserverConformance } from "@settle/fakes/conformance";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createEvmObserver, TRANSFER_TOPIC } from "./observer.js";
import { TOKENS, toUsd } from "./tokens.js";

const RPC_URL = "https://rpc.test";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const OTHER_TOKEN = "0x4200000000000000000000000000000000000006";

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const receiptFile = (hash: string) => `receipt-${hash}.json`;

const json = (body: string | object, status = 200): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

// ---------------------------------------------------------------- recorded fixtures

const RECORDED_USDC = [
  "0xce0f52a0fac15387a262b36045dfd799f6b72b7a0da1e4ae38e12934f1f0a017",
  "0xf6e663451fd56351050641ea3da12633a3b440b049991d7f549d6d338db343df",
  "0x62835f7d527c367961ac5ff879f8f09b1c8f53e95604d27d4d0f803664873981",
];
const RECORDED_MIXED = "0x10e27be3c7402a0245a96d3eaae971a613f8f2c1cef3a6e273028ad3793ca8ad";
const RECORDED_NON_USDC = "0x205fb53924bb32be6212123e0a97c16b48a461bcef8ce06ae67dba14e32c86c6";

interface RecordedLog {
  address: string;
  topics: string[];
  data: string;
  logIndex: string;
}
const recordedReceipt = (hash: string) =>
  (JSON.parse(fixture(receiptFile(hash))) as { result: { blockNumber: string; logs: RecordedLog[] } }).result;
const recordedHead = () => BigInt((JSON.parse(fixture("blockNumber.json")) as { result: string }).result);

function recordedFetch(): typeof fetch {
  return async (_url, init) => {
    const req = JSON.parse(String(init?.body)) as { method: string; params: string[] };
    if (req.method === "eth_blockNumber") return json(fixture("blockNumber.json"));
    if (req.method === "eth_getTransactionReceipt") {
      const hash = req.params[0] ?? "";
      try {
        return json(fixture(receiptFile(hash)));
      } catch {
        return json({ jsonrpc: "2.0", id: 1, result: null });
      }
    }
    return json({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "no" } });
  };
}

describe("evm observer: recorded Base receipts", () => {
  const obs = createEvmObserver({ rpc: { base: RPC_URL }, fetch: recordedFetch() });

  for (const hash of RECORDED_USDC) {
    it(`parses a USDC transfer from a recorded receipt ${hash.slice(0, 10)}`, async () => {
      const r = await obs.transfersInTx("base", hash);
      if (r.kind !== "ok" || r.value === "not_found") throw new Error(JSON.stringify(r, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
      const rec = recordedReceipt(hash);
      const log = rec.logs.find((l) => l.address === USDC && l.topics[0] === TRANSFER_TOPIC && l.topics.length === 3);
      if (!log) throw new Error("fixture has no USDC transfer");
      const t = r.value.find((x) => x.logIndex === Number(BigInt(log.logIndex)));
      expect(t).toBeDefined();
      const raw = BigInt(log.data);
      expect(t?.asset).toBe("USDC");
      expect(t?.rawAmount).toBe(raw);
      expect(t?.amount).toBe(usd(raw)); // 6 decimals: raw is micro-USD
      expect(t?.to).toBe(`0x${log.topics[2]?.slice(26)}`);
      expect(t?.to).toBe(t?.to.toLowerCase());
      expect(t?.txHash).toBe(hash);
      expect(t?.tokenContract).toBe(USDC);
      const block = BigInt(rec.blockNumber);
      expect(t?.blockNumber).toBe(block);
      expect(t?.confirmations).toBe(Number(recordedHead() - block + 1n));
    });
  }

  it("ignores unknown token contracts", async () => {
    const r = await obs.transfersInTx("base", RECORDED_NON_USDC);
    if (r.kind !== "ok" || r.value === "not_found") throw new Error("expected transfers");
    expect(r.value.length).toBeGreaterThan(0);
    for (const t of r.value) {
      expect(t.asset).toBeNull();
      expect(t.amount).toBeNull();
      expect(t.tokenContract).not.toBe(USDC);
    }
    expect(r.value.some((t) => t.tokenContract === OTHER_TOKEN)).toBe(true);
  });

  it("ignores ERC-721 Transfer logs (four topics) that share the ERC-20 topic", async () => {
    const r = await obs.transfersInTx("base", RECORDED_NON_USDC);
    if (r.kind !== "ok" || r.value === "not_found") throw new Error("expected transfers");
    const fourTopic = recordedReceipt(RECORDED_NON_USDC).logs.filter(
      (l) => l.topics[0] === TRANSFER_TOPIC && l.topics.length === 4,
    );
    expect(fourTopic.length).toBeGreaterThan(0);
    for (const l of fourTopic) expect(r.value.map((t) => t.logIndex)).not.toContain(Number(BigInt(l.logIndex)));
  });

  it("separates USDC from another token in the same transaction", async () => {
    const r = await obs.transfersInTx("base", RECORDED_MIXED);
    if (r.kind !== "ok" || r.value === "not_found") throw new Error("expected transfers");
    expect(r.value.map((t) => [t.logIndex, t.asset])).toEqual([
      [0, "USDC"],
      [1, null],
    ]);
  });

  it("tx not found returns \"not_found\"", async () => {
    const r = await obs.transfersInTx("base", `0x${"ab".repeat(32)}`);
    expect(r).toEqual({ kind: "ok", value: "not_found" });
  });

  it("rejects a malformed tx hash and an unconfigured chain without calling the network", async () => {
    const bomb = createEvmObserver({ rpc: { base: RPC_URL }, fetch: () => Promise.reject(new Error("no network")) });
    expect((await bomb.transfersInTx("base", "0x1234")).kind).toBe("rejected");
    expect((await bomb.transfersInTx("ethereum", `0x${"ab".repeat(32)}`)).kind).toBe("rejected");
  });
});

describe("evm observer: failures are unknown, never a false ok", () => {
  const hash = `0x${"cd".repeat(32)}`;
  const cases: Array<[string, typeof fetch]> = [
    ["HTTP 403", async () => json("forbidden", 403)],
    ["HTTP 500", async () => json("oops", 500)],
    ["JSON-RPC error object", async () => json({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "limit" } })],
    ["non-JSON body", async () => new Response("<html>", { status: 200 })],
    ["JSON without result", async () => json({ jsonrpc: "2.0", id: 1 })],
    ["receipt of the wrong shape", async () => json({ jsonrpc: "2.0", id: 1, result: { logs: "nope" } })],
    ["network error", async () => Promise.reject(new TypeError("fetch failed"))],
  ];
  for (const [name, f] of cases) {
    it(`${name} -> unknown (transfersInTx and transfersTo)`, async () => {
      const obs = createEvmObserver({ rpc: { base: RPC_URL }, fetch: f });
      expect((await obs.transfersInTx("base", hash)).kind).toBe("unknown");
      expect((await obs.transfersTo("base", [`0x${"11".repeat(20)}`], 0n)).kind).toBe("unknown");
      expect((await obs.head("base")).kind).toBe("unknown");
    });
  }

  it("head reads eth_blockNumber; an unconfigured chain is rejected", async () => {
    const obs = createEvmObserver({ rpc: { base: RPC_URL }, fetch: recordedFetch() });
    expect(await obs.head("base")).toEqual({ kind: "ok", value: recordedHead() });
    expect((await obs.head("ethereum")).kind).toBe("rejected");
  });

  it("RPC timeout returns unknown", async () => {
    const hang: typeof fetch = (_u, init) =>
      new Promise((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(init.signal?.reason));
      });
    const obs = createEvmObserver({ rpc: { base: RPC_URL }, fetch: hang, timeoutMs: 20 });
    const r = await obs.transfersInTx("base", hash);
    expect(r.kind).toBe("unknown");
  });

  it("evidence never contains the RPC URL (it may hold an API key)", async () => {
    const obs = createEvmObserver({
      rpc: { base: "https://rpc.example/v2/SECRETKEY" },
      fetch: async () => json("x", 500),
    });
    const r = await obs.transfersInTx("base", hash);
    expect(JSON.stringify(r)).not.toContain("SECRETKEY");
  });
});

describe("toUsd", () => {
  it("scales by registry decimals", () => {
    expect(toUsd(1_000_000_000_000_000_000n, 18)).toBe(1_000_000n);
  });
  it("is identity at 6 decimals", () => {
    expect(toUsd(123_456_789n, 6)).toBe(123_456_789n);
  });
  it("floors toward zero above 6 decimals", () => {
    expect(toUsd(999_999_999_999n, 18)).toBe(0n);
    expect(toUsd(1_999_999_999_999_999_999n, 18)).toBe(1_999_999n);
  });
  it("multiplies below 6 decimals", () => {
    expect(toUsd(12_345n, 2)).toBe(123_450_000n);
    expect(toUsd(7n, 0)).toBe(7_000_000n);
  });
  it("is exact beyond Number precision", () => {
    expect(toUsd(2n ** 80n, 6)).toBe(2n ** 80n);
  });
  it("registry has exactly one enabled entry: Base USDC at 6 decimals", () => {
    expect(TOKENS.filter((t) => t.enabled)).toEqual([
      { chain: "base", asset: "USDC", contract: USDC, decimals: 6, enabled: true },
    ]);
  });
});

// ---------------------------------------------------------------- fixture-backed fake chain

interface FakeLog {
  address: string;
  topics: string[];
  data: string;
  logIndex: number;
  txHash: string;
}
interface FakeTx {
  block: bigint;
  logs: FakeLog[];
  status?: "0x1" | "0x0";
}

const hex = (n: bigint | number) => `0x${n.toString(16)}`;
const padTopic = (addr: string) => `0x${"0".repeat(24)}${addr.slice(2).toLowerCase()}`;
const rpcOk = (result: unknown) => json({ jsonrpc: "2.0", id: 1, result });

class FakeChain {
  head = 5_000n;
  txs = new Map<string, FakeTx>();
  getLogsCalls: Array<{ fromBlock: bigint; toBlock: bigint; recipients: string[] }> = [];
  failNext = false;
  failGetLogsCall: number | null = null;
  batches: Array<Array<{ id: number; method: string; params: unknown[] }>> = [];
  hangBatch = false;

  private nextLogIndex = 0;

  private emit(to: string, token: string, raw: bigint): { txHash: string; logIndex: number } {
    const txHash = `0x${randomBytes(32).toString("hex")}`;
    const logIndex = this.nextLogIndex++ % 200;
    const log: FakeLog = {
      address: token,
      topics: [TRANSFER_TOPIC, padTopic(`0x${randomBytes(20).toString("hex")}`), padTopic(to)],
      data: `0x${raw.toString(16).padStart(64, "0")}`,
      logIndex,
      txHash,
    };
    this.txs.set(txHash, { block: this.head, logs: [log] });
    return { txHash, logIndex };
  }
  emitUsdc(to: string, amount: Usd) {
    return this.emit(to, USDC, amount);
  }
  emitReverted() {
    const txHash = `0x${randomBytes(32).toString("hex")}`;
    this.txs.set(txHash, { block: this.head, logs: [], status: "0x0" });
    return { txHash };
  }
  emitOther(to: string) {
    return this.emit(to, `0x${randomBytes(20).toString("hex")}`, 10n ** 18n);
  }
  confirm(txHash: string, n: number) {
    const tx = this.txs.get(txHash);
    if (!tx) throw new Error("unknown tx");
    tx.block = this.head - BigInt(n) + 1n;
  }

  private wire(log: FakeLog, block: bigint) {
    return {
      address: log.address,
      topics: log.topics,
      data: log.data,
      blockNumber: hex(block),
      transactionHash: log.txHash,
      logIndex: hex(log.logIndex),
      removed: false,
    };
  }

  fetch: typeof fetch = async (_url, init) => {
    if (this.failNext) {
      this.failNext = false;
      return json("boom", 500);
    }
    const parsed: unknown = JSON.parse(String(init?.body));
    if (Array.isArray(parsed)) {
      this.batches.push(parsed as Array<{ id: number; method: string; params: unknown[] }>);
      if (this.hangBatch) return new Promise<Response>(() => {});
      return json(
        (parsed as Array<{ id: number; method: string; params: unknown[] }>).map((item) => {
          const call = item.params[0] as { to: string; data: string };
          const address = `0x${call.data.slice(-40)}`;
          if (address.endsWith("dead")) return { jsonrpc: "2.0", id: item.id, error: { code: -32000, message: "header not found" } };
          let sum = 0n;
          for (const tx of this.txs.values())
            for (const l of tx.logs)
              if (l.address === call.to && (l.topics[2] ?? "").toLowerCase() === padTopic(address)) sum += BigInt(l.data);
          return { jsonrpc: "2.0", id: item.id, result: `0x${sum.toString(16).padStart(64, "0")}` };
        }),
      );
    }
    const req = parsed as { method: string; params: unknown[] };
    if (req.method === "eth_blockNumber") return rpcOk(hex(this.head));
    if (req.method === "eth_getTransactionReceipt") {
      const tx = this.txs.get(String(req.params[0]));
      if (!tx) return rpcOk(null);
      return rpcOk({
        transactionHash: String(req.params[0]),
        blockNumber: hex(tx.block),
        status: tx.status ?? "0x1",
        logs: tx.logs.map((l) => this.wire(l, tx.block)),
      });
    }
    if (req.method === "eth_getLogs") {
      const f = req.params[0] as { fromBlock: string; toBlock: string; topics: [string, null, string[]] };
      const from = BigInt(f.fromBlock);
      const to = BigInt(f.toBlock);
      const recipients = f.topics[2];
      this.getLogsCalls.push({ fromBlock: from, toBlock: to, recipients });
      if (this.failGetLogsCall === this.getLogsCalls.length) return json("boom", 502);
      const wanted = new Set(recipients.map((r) => r.toLowerCase()));
      const out = [];
      for (const tx of this.txs.values()) {
        if (tx.block < from || tx.block > to) continue;
        for (const l of tx.logs) {
          if (l.topics[0] === f.topics[0] && wanted.has((l.topics[2] ?? "").toLowerCase())) out.push(this.wire(l, tx.block));
        }
      }
      return rpcOk(out);
    }
    return json({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "method not found" } });
  };
}

const chain = new FakeChain();
describeChainObserverConformance(
  "evm over fixture-backed fetch",
  () => createEvmObserver({ rpc: { base: RPC_URL }, fetch: chain.fetch }),
  {
    emitTransfer: async ({ to, amount }) => chain.emitUsdc(to, amount),
    confirm: async (txHash, n) => chain.confirm(txHash, n),
    emitUnknownTokenTransfer: async (to) => chain.emitOther(to),
    emitReverted: async () => chain.emitReverted(),
    failNextLookup: async () => {
      chain.failNext = true;
    },
    unreadableAddress: async () => `0x${"0".repeat(36)}dead`,
  },
);

describe("evm observer: tokenBalances", () => {
  const A = `0x${"11".repeat(20)}`;
  const B = `0x${"22".repeat(20)}`;
  const C = `0x${"33".repeat(20)}`;
  const DEAD = `0x${"0".repeat(36)}dead`;

  it("balances are read at the pinned block", async () => {
    const c = new FakeChain();
    c.emitUsdc(A, usd(9_999_498n));
    const obs = createEvmObserver({ rpc: { base: RPC_URL }, fetch: c.fetch });
    const r = await obs.tokenBalances("base", [A], 50_000_000n);
    expect(r).toEqual({ kind: "ok", value: [{ address: A, asset: "USDC", amount: 9_999_498n }] });
    expect(c.batches).toHaveLength(1);
    const item = c.batches[0]?.[0];
    expect(item?.method).toBe("eth_call");
    expect(item?.params[1]).toBe(`0x${(50_000_000n).toString(16)}`);
    expect(item?.params[0]).toEqual({ to: USDC, data: `0x70a08231${"0".repeat(24)}${A.slice(2)}` });
  });

  it("a failed item omits that address and keeps the rest", async () => {
    const c = new FakeChain();
    c.emitUsdc(A, usd(5n));
    const obs = createEvmObserver({ rpc: { base: RPC_URL }, fetch: c.fetch });
    const r = await obs.tokenBalances("base", [A, DEAD, B], 10n);
    expect(r).toEqual({
      kind: "ok",
      value: [
        { address: A, asset: "USDC", amount: 5n },
        { address: B, asset: "USDC", amount: 0n },
      ],
    });
  });

  it("a malformed item result omits that address", async () => {
    const f: typeof fetch = async (_u, init) => {
      const sent = JSON.parse(String(init?.body)) as Array<{ id: number }>;
      return json([
        { jsonrpc: "2.0", id: sent[0]?.id, result: "0x" },
        { jsonrpc: "2.0", id: sent[1]?.id, result: "nope" },
        { jsonrpc: "2.0", id: sent[2]?.id, result: "0x0a" },
      ]);
    };
    const r = await createEvmObserver({ rpc: { base: RPC_URL }, fetch: f }).tokenBalances("base", [A, B, C], 1n);
    expect(r).toEqual({ kind: "ok", value: [{ address: C, asset: "USDC", amount: 10n }] });
  });

  it("a batch timeout is unknown", async () => {
    const c = new FakeChain();
    c.hangBatch = true;
    const f: typeof fetch = (u, init) =>
      new Promise((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(new DOMException("timeout", "TimeoutError")));
        void c.fetch(u, init);
      });
    const obs = createEvmObserver({ rpc: { base: RPC_URL }, fetch: f, timeoutMs: 20 });
    expect((await obs.tokenBalances("base", [A], 1n)).kind).toBe("unknown");
  });

  it("a balance scales by the token's decimals (6 -> as-is)", async () => {
    const token = TOKENS.find((t) => t.chain === "base" && t.asset === "USDC");
    expect(token?.decimals).toBe(6);
    const f: typeof fetch = async (_u, init) => {
      const sent = JSON.parse(String(init?.body)) as Array<{ id: number }>;
      return json([{ jsonrpc: "2.0", id: sent[0]?.id, result: `0x${(1_234_567n).toString(16).padStart(64, "0")}` }]);
    };
    const r = await createEvmObserver({ rpc: { base: RPC_URL }, fetch: f }).tokenBalances("base", [A], 1n);
    expect(r).toEqual({ kind: "ok", value: [{ address: A, asset: "USDC", amount: 1_234_567n }] });
  });

  it("more than 50 addresses is rejected before any call", async () => {
    const c = new FakeChain();
    const obs = createEvmObserver({ rpc: { base: RPC_URL }, fetch: c.fetch });
    const many = Array.from({ length: 51 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}`);
    const r = await obs.tokenBalances("base", many, 1n);
    expect(r.kind).toBe("rejected");
    expect(c.batches).toHaveLength(0);
    expect((await obs.tokenBalances("base", many.slice(0, 50), 1n)).kind).toBe("ok");
  });

  it("an unconfigured chain, a bad address or a negative block is rejected", async () => {
    const obs = createEvmObserver({ rpc: {}, fetch: new FakeChain().fetch });
    expect((await obs.tokenBalances("base", [A], 1n)).kind).toBe("rejected");
    const obs2 = createEvmObserver({ rpc: { base: RPC_URL }, fetch: new FakeChain().fetch });
    expect((await obs2.tokenBalances("base", ["0x12"], 1n)).kind).toBe("rejected");
    expect((await obs2.tokenBalances("base", [A], -1n)).kind).toBe("rejected");
  });

  it("parses the recorded batch response", async () => {
    const rec = JSON.parse(fixture("balanceOf-batch.json")) as { response: unknown };
    const f: typeof fetch = async () => json(rec.response as object);
    const addrs = ["0x" + "11".repeat(20), "0x" + "22".repeat(20), "0x" + "33".repeat(20)];
    const r = await createEvmObserver({ rpc: { base: RPC_URL }, fetch: f }).tokenBalances("base", addrs, 0x2faf080n);
    expect(r).toEqual({
      kind: "ok",
      value: [
        { address: addrs[0], asset: "USDC", amount: 0x98968an },
        { address: addrs[1], asset: "USDC", amount: 0n },
      ],
    });
  });
});

describe("evm observer: transfersTo scanning", () => {
  const addr = (i: number) => `0x${i.toString(16).padStart(40, "0")}`;

  it("chunks blocks to 2000 and addresses to 50, and scannedTo is the clamped head", async () => {
    const c = new FakeChain();
    c.head = 4_500n;
    const obs = createEvmObserver({ rpc: { base: RPC_URL }, fetch: c.fetch });
    const addrs = Array.from({ length: 120 }, (_, i) => addr(i + 1));
    const r = await obs.transfersTo("base", addrs, 0n);
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(r.value.scannedTo).toBe(4_500n);
    for (const call of c.getLogsCalls) {
      expect(call.toBlock - call.fromBlock + 1n).toBeLessThanOrEqual(2_000n);
      expect(call.recipients.length).toBeLessThanOrEqual(50);
      expect(call.toBlock).toBeLessThanOrEqual(4_500n);
    }
    expect(c.getLogsCalls).toHaveLength(3 * 3); // 3 block chunks x 3 address groups
    const covered = new Set(c.getLogsCalls.map((x) => `${x.fromBlock}-${x.toBlock}`));
    expect([...covered].sort()).toEqual(["0-1999", "2000-3999", "4000-4500"]);
  });

  it("scans at most maxBlocks per call (default 10,000) and the next call continues from scannedTo", async () => {
    const c = new FakeChain();
    c.head = 25_000n;
    const to = addr(9);
    const early = c.emitUsdc(to, usd(5n));
    c.confirm(early.txHash, 20_001); // mined at block 5,000
    const late = c.emitUsdc(to, usd(6n));
    c.confirm(late.txHash, 2_001); // mined at block 23,000
    const obs = createEvmObserver({ rpc: { base: RPC_URL }, fetch: c.fetch });

    const first = await obs.transfersTo("base", [to], 100n);
    if (first.kind !== "ok") throw new Error("expected ok");
    expect(first.value.scannedTo).toBe(100n + 10_000n - 1n);
    expect(first.value.transfers.map((x) => x.txHash)).toEqual([early.txHash]);
    expect(c.getLogsCalls.every((x) => x.toBlock <= 10_099n)).toBe(true);

    c.getLogsCalls = [];
    const second = await obs.transfersTo("base", [to], first.value.scannedTo + 1n);
    if (second.kind !== "ok") throw new Error("expected ok");
    expect(second.value.scannedTo).toBe(20_099n);
    expect(c.getLogsCalls[0]?.fromBlock).toBe(10_100n);

    const third = await obs.transfersTo("base", [to], second.value.scannedTo + 1n);
    if (third.kind !== "ok") throw new Error("expected ok");
    expect(third.value.scannedTo).toBe(25_000n); // the head: never beyond it
    expect(third.value.transfers.map((x) => x.txHash)).toEqual([late.txHash]);
  });

  it("maxBlocks is configurable and must stay above the poller's rescan overlap", async () => {
    const c = new FakeChain();
    const obs = createEvmObserver({ rpc: { base: RPC_URL }, fetch: c.fetch, maxBlocks: 500n });
    const r = await obs.transfersTo("base", [addr(1)], 1_000n);
    expect(r).toEqual({ kind: "ok", value: { transfers: [], scannedTo: 1_499n } });
    for (const bad of [0n, 32n, 99n]) {
      expect(() => createEvmObserver({ rpc: { base: RPC_URL }, fetch: c.fetch, maxBlocks: bad })).toThrow(/maxBlocks/);
    }
  });

  it("a failing chunk returns unknown, never a partial ok", async () => {
    const c = new FakeChain();
    c.head = 4_500n;
    const to = addr(7);
    c.emitUsdc(to, usd(5n));
    c.failGetLogsCall = 2;
    const obs = createEvmObserver({ rpc: { base: RPC_URL }, fetch: c.fetch });
    const r = await obs.transfersTo("base", [to], 0n);
    expect(r.kind).toBe("unknown");
  });

  it("never reports scannedTo beyond the head: cursor at head + 1 means no progress", async () => {
    const c = new FakeChain();
    const obs = createEvmObserver({ rpc: { base: RPC_URL }, fetch: c.fetch });
    const r = await obs.transfersTo("base", [addr(1)], c.head + 1n);
    expect(r).toEqual({ kind: "ok", value: { transfers: [], scannedTo: c.head } });
    expect(c.getLogsCalls).toHaveLength(0);
  });

  it("a node head behind the caller's cursor is unknown, not progress", async () => {
    const c = new FakeChain();
    const obs = createEvmObserver({ rpc: { base: RPC_URL }, fetch: c.fetch });
    const r = await obs.transfersTo("base", [addr(1)], c.head + 10n);
    expect(r).toEqual({ kind: "unknown", evidence: "node head behind cursor" });
  });

  it("rescanning an overlapping range returns the same transfers (idempotent)", async () => {
    const c = new FakeChain();
    const to = addr(5);
    const t = c.emitUsdc(to, usd(42n));
    const obs = createEvmObserver({ rpc: { base: RPC_URL }, fetch: c.fetch });
    const first = await obs.transfersTo("base", [to], 0n);
    const second = await obs.transfersTo("base", [to], c.head - 100n);
    if (first.kind !== "ok" || second.kind !== "ok") throw new Error("expected ok");
    const pick = (x: typeof first.value) => x.transfers.filter((y) => y.txHash === t.txHash);
    expect(pick(first.value)).toHaveLength(1);
    expect(pick(second.value)).toEqual(pick(first.value));
  });

  it("queries topics[2] with zero-padded lowercase recipients and the Transfer topic", async () => {
    const c = new FakeChain();
    const obs = createEvmObserver({ rpc: { base: RPC_URL }, fetch: c.fetch });
    await obs.transfersTo("base", [`0x${"AB".repeat(20)}`], 0n);
    expect(c.getLogsCalls[0]?.recipients).toEqual([`0x${"0".repeat(24)}${"ab".repeat(20)}`]);
  });

  it("a hostile token with unreadable data cannot stall the scan, but a malformed USDC log is unknown", async () => {
    const c = new FakeChain();
    const to = addr(9);
    const base = c.fetch;
    const mk = (address: string): typeof fetch => async (u, init) => {
      const req = JSON.parse(String(init?.body)) as { method: string };
      if (req.method !== "eth_getLogs") return base(u, init);
      return rpcOk([
        {
          address,
          topics: [TRANSFER_TOPIC, padTopic(addr(1)), padTopic(to)],
          data: "0x",
          blockNumber: "0x10",
          transactionHash: `0x${"ee".repeat(32)}`,
          logIndex: "0x0",
        },
      ]);
    };
    const hostile = await createEvmObserver({ rpc: { base: RPC_URL }, fetch: mk(OTHER_TOKEN) }).transfersTo("base", [to], 0n);
    expect(hostile).toEqual({ kind: "ok", value: { transfers: [], scannedTo: c.head } });
    const real = await createEvmObserver({ rpc: { base: RPC_URL }, fetch: mk(USDC) }).transfersTo("base", [to], 0n);
    expect(real.kind).toBe("unknown");
  });

  it("drops logs whose recipient was not requested (a misbehaving node)", async () => {
    const c = new FakeChain();
    const mine = addr(3);
    const base = c.fetch;
    const lying: typeof fetch = async (u, init) => {
      const req = JSON.parse(String(init?.body)) as { method: string };
      if (req.method !== "eth_getLogs") return base(u, init);
      return rpcOk([
        {
          address: USDC,
          topics: [TRANSFER_TOPIC, padTopic(addr(1)), padTopic(addr(4))],
          data: `0x${"1".padStart(64, "0")}`,
          blockNumber: "0x10",
          transactionHash: `0x${"ee".repeat(32)}`,
          logIndex: "0x0",
        },
      ]);
    };
    const r = await createEvmObserver({ rpc: { base: RPC_URL }, fetch: lying }).transfersTo("base", [mine], 0n);
    expect(r).toEqual({ kind: "ok", value: { transfers: [], scannedTo: c.head } });
  });
});

describe("evm observer: token registry is real", () => {
  const rpcUrl = process.env.EVM_RPC_BASE;
  const call = async (to: string, data: string): Promise<string> => {
    const res = await fetch(rpcUrl as string, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "curl/8.4" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }),
    });
    const body = (await res.json()) as { result?: string; error?: unknown };
    if (typeof body.result !== "string") throw new Error(`eth_call failed: ${JSON.stringify(body.error)}`);
    return body.result;
  };
  const decodeString = (h: string): string => {
    const len = Number(BigInt(`0x${h.slice(2 + 64, 2 + 128)}`));
    return Buffer.from(h.slice(2 + 128, 2 + 128 + len * 2), "hex").toString("utf8");
  };

  it.skipIf(!rpcUrl)("token registry is real", async () => {
    for (const t of TOKENS.filter((x) => x.enabled && x.chain === "base")) {
      const decimals = Number(BigInt(await call(t.contract, "0x313ce567")));
      const symbol = decodeString(await call(t.contract, "0x95d89b41"));
      expect({ contract: t.contract, decimals, symbol }).toEqual({
        contract: t.contract,
        decimals: t.decimals,
        symbol: t.asset,
      });
    }
  });
});
