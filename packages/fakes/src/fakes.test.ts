import { normalizeAddress, usd, type Usd } from "@settle/contracts";
import { secretHandoff } from "@settle/ports";
import { migrateFakes } from "@settle/persistence/fake-schema";
import { useTestDb } from "@settle/persistence/testing";
import { privateKeyToAccount } from "viem/accounts";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  FixedClock,
  SeqIds,
  createFakeBanks,
  createFakeChain,
  createFakeNotifier,
  createFakeVault,
  createFakeWallet,
  createFakeWatcher,
  memoryStore,
  type FakeChain,
} from "./index.js";
import {
  describeAddressWatcherConformance,
  describeBankDirectoryConformance,
  describeChainObserverConformance,
  describeWalletProviderConformance,
} from "./conformance/index.js";

const ctx = useTestDb();
beforeAll(async () => {
  await migrateFakes(ctx.ownerUrl);
});
beforeEach(async () => {
  await ctx.owner`truncate fake.kv`;
});

const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
// The well-known address of private key 1 (the same vector pins @settle/adapter-evm's deriveEvmAddress).
const ONE = "0000000000000000000000000000000000000000000000000000000000000001";
const ONE_ADDRESS = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;

function chainControls(c: () => FakeChain) {
  return {
    emitTransfer: async (t: { to: string; amount: Usd }) => {
      const e = await c().emit(t);
      return { txHash: e.txHash, logIndex: e.logIndex };
    },
    confirm: (txHash: string, n: number) => c().confirm(txHash, n),
    emitUnknownTokenTransfer: async (to: string) => {
      const e = await c().emit({ to, amount: usd(1n), tokenContract: "0x" + "ab".repeat(20) });
      return { txHash: e.txHash, logIndex: e.logIndex };
    },
    failNextLookup: () => c().failNextLookup(),
  };
}

describe("SecretHandoff", () => {
  it("is not serialisable", () => {
    const k = secretHandoff("super-secret-key-material");
    expect(JSON.stringify({ k })).not.toContain("super-secret");
    expect(JSON.stringify({ k })).toBe('{"k":"[secret]"}');
    expect(String(k)).toBe("[secret]");
    expect(`${k}`).toBe("[secret]");
    expect(k.reveal()).toBe("super-secret-key-material");
  });
  it("is hidden from util.inspect", async () => {
    const { inspect } = await import("node:util");
    expect(inspect(secretHandoff("super-secret-key-material"))).toBe("[secret]");
  });
});

{
  let watcher = createFakeWatcher();
  describeAddressWatcherConformance("FakeWatcher", () => (watcher = createFakeWatcher()), {
    watched: (chain) => watcher.watched(chain),
  });
}

for (const mode of ["memory", "postgres"] as const) {
  describe(`fakes (${mode})`, () => {
    const opts = () => (mode === "postgres" ? { db: ctx.db } : {});
    let chain: FakeChain;
    beforeEach(() => {
      chain = createFakeChain(opts());
    });

    describeChainObserverConformance(`FakeChain ${mode}`, () => chain, chainControls(() => chain));
    describeBankDirectoryConformance(`FakeBanks ${mode}`, () => createFakeBanks(), {
      knownAccount: () => ({ bankCode: "058", accountNumber: "0123456789", accountName: "ADA OKONKWO" }),
      unresolvableAccount: () => ({ bankCode: "058", accountNumber: "1111111111" }),
      unknownAccount: () => ({ bankCode: "058", accountNumber: "0000000000" }),
    });
    describeWalletProviderConformance(`FakeWallet ${mode}`, () => createFakeWallet(opts()));

    describe("FakeChain semantics", () => {
      it("emits Base USDC with head+1 block, advancing head", async () => {
        const t = await chain.emit({ to: addr(1), amount: usd(5_000_000n) });
        expect(t).toMatchObject({
          chain: "base",
          tokenContract: USDC_BASE,
          asset: "USDC",
          rawAmount: 5_000_000n,
          amount: 5_000_000n,
          logIndex: 0,
          confirmations: 1,
        });
        expect(t.txHash).toMatch(/^0x[0-9a-f]{64}$/);
        const t2 = await chain.emit({ to: addr(1), amount: usd(1n) });
        expect(t2.blockNumber).toBe(t.blockNumber + 1n);
        const again = await chain.transfersInTx("base", t.txHash);
        expect(again.kind === "ok" && again.value !== "not_found" && again.value[0]?.confirmations).toBe(2);
      });
      it("confirm sets exact confirmations; vanish yields not_found", async () => {
        const t = await chain.emit({ to: addr(2), amount: usd(1n) });
        await chain.confirm(t.txHash, 12);
        const r = await chain.transfersInTx("base", t.txHash);
        expect(r.kind === "ok" && r.value !== "not_found" && r.value[0]?.confirmations).toBe(12);
        await chain.vanish(t.txHash);
        expect(await chain.transfersInTx("base", t.txHash)).toEqual({ kind: "ok", value: "not_found" });
        const scan = await chain.transfersTo("base", [addr(2)], 0n);
        expect(scan.kind === "ok" && scan.value.transfers).toEqual([]);
      });
      it("unknown token contract has null asset and amount", async () => {
        const t = await chain.emit({
          to: addr(3),
          amount: usd(1n),
          tokenContract: "0x" + "ab".repeat(20),
        });
        expect(t.asset).toBeNull();
        expect(t.amount).toBeNull();
      });
      it("transfersTo matches case-insensitively and reports scannedTo = head", async () => {
        const to = "0x" + "AbCdEf".repeat(6) + "1234";
        const t = await chain.emit({ to, amount: usd(7n) });
        const r = await chain.transfersTo("base", [to.toUpperCase().replace("0X", "0x")], 0n);
        expect(r.kind).toBe("ok");
        if (r.kind !== "ok") return;
        expect(r.value.transfers.map((x) => x.txHash)).toEqual([t.txHash]);
        expect(r.value.transfers[0]?.to).toBe(normalizeAddress("base", to));
        expect(r.value.scannedTo).toBe(t.blockNumber);
        const later = await chain.transfersTo("base", [to], t.blockNumber + 1n);
        expect(later.kind === "ok" && later.value.transfers).toEqual([]);
      });
    });

    describe("FakeChain ordering", () => {
      it("confirm never lowers the head", async () => {
        const a = await chain.emit({ to: addr(10), amount: usd(1n) });
        await chain.confirm(a.txHash, 12);
        const b = await chain.emit({ to: addr(10), amount: usd(1n) });
        await chain.confirm(a.txHash, 3);
        const r = await chain.transfersTo("base", [addr(10)], 0n);
        expect(b.blockNumber).toBe(a.blockNumber + 11n + 1n);
        expect(r.kind === "ok" && r.value.scannedTo).toBe(b.blockNumber);
      });
      it("concurrent emits get distinct blocks and are visible once scannedTo covers them", async () => {
        const to = addr(11);
        const emitted = await Promise.all(Array.from({ length: 8 }, () => chain.emit({ to, amount: usd(1n) })));
        expect(new Set(emitted.map((e) => e.blockNumber)).size).toBe(8);
        const r = await chain.transfersTo("base", [to], 0n);
        if (r.kind !== "ok") throw new Error("expected ok");
        expect(r.value.transfers).toHaveLength(8);
      });
    });

    describe("other fakes", () => {
      it("FakeWallet is stable per account and retry-safe", async () => {
        const w = createFakeWallet(opts());
        expect(w.manifest).toEqual({
          provider: "fake",
          receive: [{ chain: "base", assets: ["USDC"] }],
          createAccountRetrySafe: true,
        });
        const a = await w.createAccount({ userId: "u1", label: "main" });
        const b = await w.createAccount({ userId: "u2", label: "main" });
        const a2 = await w.createAccount({ userId: "u1", label: "main" });
        if (a.kind !== "ok" || b.kind !== "ok" || a2.kind !== "ok") throw new Error("expected ok");
        expect(a.value.addresses[0]?.address).toMatch(/^0x[0-9a-f]{40}$/);
        expect(a.value.addresses[0]?.address).not.toBe(b.value.addresses[0]?.address);
        expect(a2.value.providerAccountId).toBe(a.value.providerAccountId);
        expect(a2.value.addresses).toEqual(a.value.addresses);
        expect(a2.value.key?.reveal()).toBe(a.value.key?.reveal());
        expect(JSON.stringify(a.value)).not.toContain(a.value.key?.reveal() ?? "missing");
      });
      it("FakeWallet createAccount is atomic under concurrency", async () => {
        const w = createFakeWallet(opts());
        const rs = await Promise.all(Array.from({ length: 10 }, () => w.createAccount({ userId: "race", label: "main" })));
        const ids = new Set(rs.map((r) => (r.kind === "ok" ? r.value.providerAccountId : "fail")));
        expect(ids.size).toBe(1);
        expect(ids.has("fail")).toBe(false);
        const addrs = new Set(rs.map((r) => (r.kind === "ok" ? r.value.addresses[0]?.address : "fail")));
        expect(addrs.size).toBe(1);
      });
      it("FakeNotifier records sends and extracts the sign-in code", async () => {
        const n = createFakeNotifier(opts());
        await n.send({ channel: "sms", to: "+2348000000001", template: "sign_in_code", data: { code: "111111" } });
        await n.send({ channel: "sms", to: "+2348000000001", template: "sign_in_code", data: { code: "482913" } });
        await n.send({ channel: "email", to: "a@b.co", template: "payment_received", data: { amount: "5" } });
        expect(await n.sent()).toHaveLength(3);
        expect(await n.lastCode("+2348000000001")).toBe("482913");
        expect(await n.lastCode("a@b.co")).toBeUndefined();
      });
      it("FakeVault records escrowed keys after checking they derive the address", async () => {
        const v = createFakeVault(opts());
        const key = ONE.toUpperCase();
        expect(await v.escrow("ref1", secretHandoff(`0x${key}`), { evmAddress: ONE_ADDRESS.toUpperCase().replace("0X", "0x") }))
          .toEqual({ kind: "ok", value: undefined });
        expect(await v.escrowed("ref1")).toBe(`0x${key}`);
        expect(await v.escrowed("nope")).toBeUndefined();
        const other = `0x${"0".repeat(39)}2`;
        expect(await v.escrow("ref2", secretHandoff(ONE), { evmAddress: other })).toMatchObject({
          kind: "rejected",
          code: "ESCROW_KEY_MISMATCH",
        });
        expect(await v.escrow("ref3", secretHandoff("k"), { evmAddress: other })).toMatchObject({ code: "ESCROW_KEY_MISMATCH" });
        expect(await v.escrowed("ref2")).toBeUndefined();
        expect(await v.escrowed("ref3")).toBeUndefined();
      });
      it("FakeWallet keys are real secp256k1 keys that derive every EVM address it returns", async () => {
        const w = createFakeWallet(opts());
        const a = await w.createAccount({ userId: "u1", label: "main" });
        if (a.kind !== "ok") throw new Error("expected ok");
        const key = a.value.key?.reveal() ?? "";
        expect(key).toMatch(/^[0-9a-f]{64}$/);
        const evm = a.value.addresses.filter((x) => x.chain !== "solana");
        expect(evm.length).toBeGreaterThan(0);
        for (const x of evm) expect(x.address).toBe(privateKeyToAccount(`0x${key}`).address.toLowerCase());
        const v = createFakeVault(opts());
        const [first] = evm;
        if (!a.value.key || !first) throw new Error("expected a key and an EVM address");
        expect((await v.escrow("w", a.value.key, { evmAddress: first.address })).kind).toBe("ok");
      });
    });
  });
}

describe("FakeChain emit publishes the transfer before advancing the head", () => {
  it("a head write is always preceded by the transfer being stored", async () => {
    const inner = memoryStore();
    let seenAtHeadWrite = -1;
    const probe = {
      ...inner,
      put: async (ns: string, key: string, value: unknown) => {
        if (ns === "head") seenAtHeadWrite = (await inner.list("transfer")).length;
        return inner.put(ns, key, value);
      },
      raise: async (ns: string, key: string, n: number) => {
        if (ns === "head") seenAtHeadWrite = (await inner.list("transfer")).length;
        return inner.raise(ns, key, n);
      },
    };
    const c = createFakeChain({ store: probe });
    await c.emit({ to: addr(12), amount: usd(1n) });
    expect(seenAtHeadWrite).toBe(1);
  });
});

describe("FakeStore", () => {
  it("memory get returns a copy", async () => {
    const s = memoryStore();
    await s.put("n", "k", { a: 1 });
    const v = await s.get<{ a: number }>("n", "k");
    if (v) v.a = 99;
    expect(await s.get("n", "k")).toEqual({ a: 1 });
  });
});

describe("FakeBanks seed", () => {
  it("lists the seeded banks", async () => {
    const r = await createFakeBanks().banks();
    expect(r).toEqual({
      kind: "ok",
      value: [
        { code: "058", name: "GTBank" },
        { code: "044", name: "Access Bank" },
      ],
    });
  });
  it("rejects with BANK_ACCOUNT_UNRESOLVED", async () => {
    const r = await createFakeBanks().resolveAccount({ bankCode: "044", accountNumber: "9999999999" });
    expect(r).toMatchObject({ kind: "rejected", code: "BANK_ACCOUNT_UNRESOLVED" });
  });
});

describe("deterministic clock and ids", () => {
  it("FixedClock advances only when told", () => {
    const c = new FixedClock(new Date("2026-01-01T00:00:00Z"));
    expect(c.now().toISOString()).toBe("2026-01-01T00:00:00.000Z");
    c.advance(1000);
    expect(c.now().toISOString()).toBe("2026-01-01T00:00:01.000Z");
  });
  it("SeqIds yields a predictable sequence", () => {
    const ids = new SeqIds("t");
    expect([ids.id(), ids.id()]).toEqual(["t-1", "t-2"]);
  });
});
