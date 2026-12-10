import { usd, type Usd } from "@settle/contracts";
import type { ChainObserver, ObservedTransfer } from "@settle/ports";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

/** How a suite arranges state on the system under test (a fake, or a fixture-backed real adapter). */
export interface ChainObserverControls {
  /** Arranges one Base USDC transfer to `to` and returns where it landed. */
  emitTransfer(t: { to: string; amount: Usd }): Promise<{ txHash: string; logIndex: number }>;
  /** Arranges that the transfer in `txHash` has exactly `n` confirmations. */
  confirm(txHash: string, n: number): Promise<void>;
  /** Arranges a transfer to `to` of a token contract the adapter does not recognise. */
  emitUnknownTokenTransfer?(to: string): Promise<{ txHash: string; logIndex: number }>;
  /** Arranges a mined transaction that reverted (a receipt with no Transfer logs). */
  emitReverted?(): Promise<{ txHash: string }>;
  /** Arranges that the next lookup (either method) fails inconclusively, e.g. an RPC timeout. */
  failNextLookup?(): Promise<void>;
  /** An address the system under test cannot read a balance for. */
  unreadableAddress?(): Promise<string>;
}

/** A missing control must fail the case loudly, never skip it. */
function need<K extends keyof ChainObserverControls>(c: ChainObserverControls, k: K): NonNullable<ChainObserverControls[K]> {
  const f = c[k];
  if (!f) throw new Error(`control not provided: ${k}`);
  return f.bind(c) as NonNullable<ChainObserverControls[K]>;
}

const randomAddress = () => `0x${randomBytes(20).toString("hex")}`;
const HEX = /^0x[0-9a-f]+$/;

function assertShape(t: ObservedTransfer): void {
  expect(t.chain).toBe("base");
  expect(t.txHash).toMatch(HEX);
  expect(t.to).toBe(t.to.toLowerCase());
  expect(t.from).toBe(t.from.toLowerCase());
  expect(t.tokenContract).toBe(t.tokenContract.toLowerCase());
  expect(Number.isInteger(t.logIndex)).toBe(true);
  expect(typeof t.rawAmount).toBe("bigint");
  expect(typeof t.blockNumber).toBe("bigint");
  expect(Number.isInteger(t.confirmations)).toBe(true);
}

async function transfersOf(obs: ChainObserver, txHash: string): Promise<ObservedTransfer[]> {
  const r = await obs.transfersInTx("base", txHash);
  if (r.kind !== "ok" || r.value === "not_found") throw new Error(`expected transfers, got ${JSON.stringify(r)}`);
  return r.value;
}

export function describeChainObserverConformance(
  name: string,
  makeObserver: () => ChainObserver | Promise<ChainObserver>,
  controls: ChainObserverControls,
): void {
  describe(`ChainObserver conformance: ${name}`, () => {
    it("transfersInTx returns not_found for an unknown tx", async () => {
      const r = await (await makeObserver()).transfersInTx("base", `0x${randomBytes(32).toString("hex")}`);
      expect(r).toEqual({ kind: "ok", value: "not_found" });
    });

    it("transfersInTx returns the transfer with a normalised shape", async () => {
      const to = randomAddress();
      const { txHash, logIndex } = await controls.emitTransfer({ to, amount: usd(2_500_000n) });
      const t = (await transfersOf(await makeObserver(), txHash)).find((x) => x.logIndex === logIndex);
      expect(t).toBeDefined();
      if (!t) return;
      assertShape(t);
      expect(t.txHash).toBe(txHash.toLowerCase());
      expect(t.to).toBe(to);
      expect(t.asset).toBe("USDC");
      expect(t.amount).toBe(2_500_000n);
    });

    it("transfersInTx accepts an upper-case tx hash", async () => {
      const { txHash } = await controls.emitTransfer({ to: randomAddress(), amount: usd(1n) });
      const found = await transfersOf(await makeObserver(), `0x${txHash.slice(2).toUpperCase()}`);
      expect(found.length).toBeGreaterThan(0);
    });

    it("txReceipt returns not_found for an unknown tx, and the block and confirmations of a mined one", async () => {
      const obs = await makeObserver();
      expect(await obs.txReceipt("base", `0x${randomBytes(32).toString("hex")}`)).toEqual({ kind: "ok", value: "not_found" });
      const { txHash } = await controls.emitTransfer({ to: randomAddress(), amount: usd(1n) });
      await controls.confirm(txHash, 12);
      const [t] = await transfersOf(obs, txHash);
      const r = await obs.txReceipt("base", `0x${txHash.slice(2).toUpperCase()}`);
      expect(r).toEqual({ kind: "ok", value: { blockNumber: t?.blockNumber, confirmations: 12, status: "success" } });
    });

    it("txReceipt finds a reverted transaction that transfersInTx shows no transfers for", async () => {
      const { txHash } = await need(controls, "emitReverted")();
      const obs = await makeObserver();
      const r = await obs.txReceipt("base", txHash);
      if (r.kind !== "ok" || r.value === "not_found") throw new Error(`expected a receipt, got ${JSON.stringify(r, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))}`);
      expect(r.value.status).toBe("reverted");
      expect(typeof r.value.blockNumber).toBe("bigint");
      const logs = await obs.transfersInTx("base", txHash);
      expect(logs.kind === "ok" && (logs.value === "not_found" || logs.value.length === 0)).toBe(true);
    });

    it("reports the confirmations the controls arranged", async () => {
      const { txHash, logIndex } = await controls.emitTransfer({ to: randomAddress(), amount: usd(1n) });
      await controls.confirm(txHash, 12);
      const t = (await transfersOf(await makeObserver(), txHash)).find((x) => x.logIndex === logIndex);
      expect(t?.confirmations).toBe(12);
    });

    it("transfersTo matches addresses case-insensitively and lowercases results", async () => {
      const to = randomAddress();
      const { txHash } = await controls.emitTransfer({ to, amount: usd(3_000_000n) });
      const mixed = `0x${to.slice(2).toUpperCase()}`;
      const r = await (await makeObserver()).transfersTo("base", [mixed], 0n);
      expect(r.kind).toBe("ok");
      if (r.kind !== "ok") return;
      const hit = r.value.transfers.filter((t) => t.txHash === txHash.toLowerCase());
      expect(hit).toHaveLength(1);
      const [t] = hit;
      if (!t) return;
      assertShape(t);
      expect(t.to).toBe(to);
      expect(typeof r.value.scannedTo).toBe("bigint");
      expect(r.value.scannedTo >= t.blockNumber).toBe(true);
    });

    it("transfersTo excludes other addresses and blocks before fromBlock", async () => {
      const to = randomAddress();
      const { txHash } = await controls.emitTransfer({ to, amount: usd(1n) });
      const obs = await makeObserver();
      const other = await obs.transfersTo("base", [randomAddress()], 0n);
      expect(other.kind === "ok" && other.value.transfers).toEqual([]);
      const first = await obs.transfersTo("base", [to], 0n);
      if (first.kind !== "ok") throw new Error("expected ok");
      const mine = first.value.transfers.find((t) => t.txHash === txHash.toLowerCase());
      if (!mine) throw new Error("emitted transfer not returned");
      const after = await obs.transfersTo("base", [to], mine.blockNumber + 1n);
      expect(after.kind === "ok" && after.value.transfers).toEqual([]);
    });

    it("unknown token contracts surface with asset null and amount null (transfersInTx)", async () => {
      const to = randomAddress();
      const { txHash, logIndex } = await need(controls, "emitUnknownTokenTransfer")(to);
      const t = (await transfersOf(await makeObserver(), txHash)).find((x) => x.logIndex === logIndex);
      expect(t?.asset).toBeNull();
      expect(t?.amount).toBeNull();
    });

    it("unknown token contracts surface with asset null and amount null (transfersTo)", async () => {
      const to = randomAddress();
      const { txHash } = await need(controls, "emitUnknownTokenTransfer")(to);
      const r = await (await makeObserver()).transfersTo("base", [to], 0n);
      if (r.kind !== "ok") throw new Error("expected ok");
      const t = r.value.transfers.find((x) => x.txHash === txHash.toLowerCase());
      expect(t).toBeDefined();
      expect(t?.asset).toBeNull();
      expect(t?.amount).toBeNull();
    });

    it("head is at or beyond the block of every transfer it has shown", async () => {
      const to = randomAddress();
      const { txHash } = await controls.emitTransfer({ to, amount: usd(1n) });
      const obs = await makeObserver();
      const [t] = await transfersOf(obs, txHash);
      const head = await obs.head("base");
      if (head.kind !== "ok" || !t) throw new Error(`expected a head, got ${JSON.stringify(head)}`);
      expect(typeof head.value).toBe("bigint");
      expect(head.value >= t.blockNumber).toBe(true);
    });

    it("transfersInTx returns unknown when the lookup fails", async () => {
      const { txHash } = await controls.emitTransfer({ to: randomAddress(), amount: usd(1n) });
      await need(controls, "failNextLookup")();
      const r = await (await makeObserver()).transfersInTx("base", txHash);
      expect(r.kind).toBe("unknown");
    });

    it("transfersTo returns unknown when the lookup fails", async () => {
      await need(controls, "failNextLookup")();
      const r = await (await makeObserver()).transfersTo("base", [randomAddress()], 0n);
      expect(r.kind).toBe("unknown");
    });

    it("tokenBalances returns an Outcome and never reports an unread address as zero", async () => {
      const obs = await makeObserver();
      const funded = randomAddress();
      await controls.emitTransfer({ to: funded, amount: usd(2_500_000n) });
      const head = await obs.head("base");
      if (head.kind !== "ok") throw new Error("expected a head");
      const dead = await need(controls, "unreadableAddress")();
      const r = await obs.tokenBalances("base", [funded, dead], head.value);
      expect(r.kind).toBe("ok");
      if (r.kind !== "ok") return;
      const mine = r.value.filter((b) => b.address === funded);
      expect(mine).toEqual([{ address: funded, asset: "USDC", amount: 2_500_000n }]);
      expect(r.value.some((b) => b.address === dead)).toBe(false);
      for (const b of r.value) expect(b.address).toBe(b.address.toLowerCase());
    });
  });
}
