import { normalizeAddress, ok, rejected, unknown, usd, type Asset, type Chain, type Usd } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import type { ChainObserver, ObservedTransfer, TxReceipt } from "@settle/ports";
import { randomBytes } from "node:crypto";
import { storeFor, type FakeStore } from "./store.js";

const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const KNOWN_TOKENS: Record<string, { asset: Asset; decimals: number }> = {
  [`base:${BASE_USDC}`]: { asset: "USDC", decimals: 6 },
};

/** JSON-safe stored form (bigints as strings). */
type Stored = Omit<ObservedTransfer, "rawAmount" | "amount" | "blockNumber" | "confirmations"> & {
  rawAmount: string;
  amount: string | null;
  blockNumber: string;
  vanished: boolean;
};

export type EmitInput = Partial<ObservedTransfer> & { to: string; amount: Usd };

export interface FakeChain extends ChainObserver {
  emit(t: EmitInput): Promise<ObservedTransfer>;
  confirm(txHash: string, confirmations: number): Promise<void>;
  /** A mined transaction that reverted: a receipt with no Transfer logs, in the next block. */
  emitReverted(t?: { txHash?: string; chain?: Chain }): Promise<{ txHash: string; blockNumber: bigint }>;
  vanish(txHash: string): Promise<void>;
  setHead(block: bigint, chain?: Chain): Promise<void>;
  /** Test hook: the next transfersInTx/transfersTo call returns `unknown`. */
  failNextLookup(): Promise<void>;
  /**
   * Test override: pins `address`'s balance (latest override wins) on top of the value derived from
   * the transfers the fake recorded. `tokenBalances` reports it at every block.
   */
  setBalance(chain: Chain, address: string, asset: Asset, amount: Usd): Promise<void>;
  /** Drops every `setBalance` override. */
  clearBalances(): Promise<void>;
}

const MAX_BALANCE_ADDRESSES = 50;

export function createFakeChain(opts: { db?: Db; store?: FakeStore } = {}): FakeChain {
  return new FakeChainImpl(opts.store ?? storeFor(opts.db));
}

const keyOf = (s: { chain: Chain; txHash: string; logIndex: number }) => `${s.chain}:${s.txHash}:${s.logIndex}`;

class FakeChainImpl implements FakeChain {
  constructor(private readonly store: FakeStore) {}

  private async tip(chain: Chain): Promise<bigint> {
    return BigInt((await this.store.get<number>("head", chain)) ?? 0);
  }

  private view(s: Stored, head: bigint): ObservedTransfer {
    const block = BigInt(s.blockNumber);
    return {
      chain: s.chain,
      txHash: s.txHash,
      logIndex: s.logIndex,
      tokenContract: s.tokenContract,
      asset: s.asset,
      from: s.from,
      to: s.to,
      rawAmount: BigInt(s.rawAmount),
      amount: s.amount === null ? null : usd(BigInt(s.amount)),
      blockNumber: block,
      confirmations: head >= block ? Number(head - block + 1n) : 0,
    };
  }

  async emit(t: EmitInput): Promise<ObservedTransfer> {
    const chain = t.chain ?? "base";
    const tokenContract = (t.tokenContract ?? BASE_USDC).toLowerCase();
    const token = KNOWN_TOKENS[`${chain}:${tokenContract}`];
    return this.store.lock(`emit:${chain}`, async () => {
    // Publish the transfer first and advance the head after: a scan that reads head H must
    // see every transfer in blocks <= H.
    const block = (await this.tip(chain)) + 1n;
    const txHash = (t.txHash ?? `0x${randomBytes(32).toString("hex")}`).toLowerCase();
    const stored: Stored = {
      chain,
      txHash,
      logIndex: t.logIndex ?? 0,
      tokenContract,
      asset: token?.asset ?? null,
      from: normalizeAddress(chain, t.from ?? `0x${randomBytes(20).toString("hex")}`),
      to: normalizeAddress(chain, t.to),
      rawAmount: String(t.rawAmount ?? t.amount),
      amount: token ? String(t.amount) : null,
      blockNumber: String(t.blockNumber ?? block),
      vanished: false,
    };
    await this.store.put("transfer", keyOf(stored), stored);
    await this.store.raise("head", chain, Number(BigInt(stored.blockNumber) > block ? BigInt(stored.blockNumber) : block));
    return this.view(stored, await this.tip(chain));
    });
  }

  private async byTx(txHash: string, chain?: Chain): Promise<Stored[]> {
    const hash = txHash.toLowerCase();
    const all = await this.store.list<Stored>("transfer");
    return all.filter((s) => s.txHash === hash && (!chain || s.chain === chain));
  }

  async confirm(txHash: string, confirmations: number): Promise<void> {
    const [s] = await this.byTx(txHash);
    if (!s) throw new Error(`FakeChain.confirm: unknown tx ${txHash}`);
    await this.store.lock(`emit:${s.chain}`, () =>
      this.store.raise("head", s.chain, Number(BigInt(s.blockNumber) + BigInt(confirmations) - 1n)),
    );
  }

  async emitReverted(t: { txHash?: string; chain?: Chain } = {}): Promise<{ txHash: string; blockNumber: bigint }> {
    const chain = t.chain ?? "base";
    const txHash = (t.txHash ?? `0x${randomBytes(32).toString("hex")}`).toLowerCase();
    return this.store.lock(`emit:${chain}`, async () => {
      const block = (await this.tip(chain)) + 1n;
      await this.store.put("reverted", `${chain}:${txHash}`, String(block));
      await this.store.raise("head", chain, Number(block));
      return { txHash, blockNumber: block };
    });
  }

  async vanish(txHash: string): Promise<void> {
    for (const s of await this.byTx(txHash)) await this.store.put("transfer", keyOf(s), { ...s, vanished: true });
  }

  async setHead(block: bigint, chain: Chain = "base"): Promise<void> {
    await this.store.put("head", chain, Number(block));
  }

  async failNextLookup(): Promise<void> {
    await this.store.put("fail", "next", true);
  }

  private async consumeFailure(): Promise<boolean> {
    if (!(await this.store.get<boolean>("fail", "next"))) return false;
    await this.store.put("fail", "next", false);
    return true;
  }

  async head(chain: Chain) {
    return ok(await this.tip(chain));
  }

  async txReceipt(chain: Chain, txHash: string) {
    if (await this.consumeFailure()) return unknown<TxReceipt | "not_found">("fake chain lookup failed");
    const head = await this.tip(chain);
    const at = (block: bigint, status: TxReceipt["status"]): TxReceipt => ({ blockNumber: block, confirmations: head >= block ? Number(head - block + 1n) : 0, status });
    const [live] = (await this.byTx(txHash, chain)).filter((s) => !s.vanished);
    if (live) return ok(at(BigInt(live.blockNumber), "success"));
    const reverted = await this.store.get<string>("reverted", `${chain}:${txHash.toLowerCase()}`);
    if (reverted !== undefined && reverted !== null) return ok(at(BigInt(reverted), "reverted"));
    return ok("not_found" as const);
  }

  async transfersInTx(chain: Chain, txHash: string) {
    if (await this.consumeFailure()) return unknown<ObservedTransfer[] | "not_found">("fake chain lookup failed");
    const live = (await this.byTx(txHash, chain)).filter((s) => !s.vanished);
    if (live.length === 0) return ok("not_found" as const);
    const head = await this.tip(chain);
    return ok(live.map((s) => this.view(s, head)));
  }

  async setBalance(chain: Chain, address: string, asset: Asset, amount: Usd): Promise<void> {
    const seq = await this.store.incr("balseq", "n");
    await this.store.put("balance", `${String(seq).padStart(12, "0")}:${chain}:${normalizeAddress(chain, address)}:${asset}`, {
      seq,
      chain,
      address: normalizeAddress(chain, address),
      asset,
      amount: String(amount),
    });
  }

  /** `FakeStore` never deletes, so a reset marker (its sequence number) hides every older override. */
  async clearBalances(): Promise<void> {
    await this.store.put("balreset", "latest", await this.store.incr("balseq", "n"));
  }

  async tokenBalances(chain: Chain, addresses: string[], atBlock: bigint) {
    if (addresses.length > MAX_BALANCE_ADDRESSES) {
      return rejected<Array<{ address: string; asset: Asset; amount: Usd }>>("TOO_MANY_ADDRESSES", `at most ${MAX_BALANCE_ADDRESSES} addresses per call`);
    }
    const wanted = [...new Set(addresses.map((a) => normalizeAddress(chain, a)))].filter((a) => !a.endsWith("dead"));
    const transfers = (await this.store.list<Stored>("transfer")).filter(
      (s) => s.chain === chain && !s.vanished && s.amount !== null && s.asset === "USDC" && BigInt(s.blockNumber) <= atBlock,
    );
    const reset = (await this.store.get<number>("balreset", "latest")) ?? 0;
    const overrides = new Map<string, bigint>();
    const stored = await this.store.list<{ seq: number; chain: Chain; address: string; asset: Asset; amount: string }>("balance");
    for (const o of stored.sort((a, b) => a.seq - b.seq)) {
      if (o.seq > reset && o.chain === chain) overrides.set(`${o.address}:${o.asset}`, BigInt(o.amount)); // latest wins
    }
    return ok(
      wanted.map((address) => {
        let sum = 0n;
        for (const s of transfers) {
          if (s.to === address) sum += BigInt(s.amount ?? "0");
          if (s.from === address) sum -= BigInt(s.amount ?? "0");
        }
        return { address, asset: "USDC" as Asset, amount: usd(overrides.get(`${address}:USDC`) ?? sum) };
      }),
    );
  }

  async transfersTo(chain: Chain, addresses: string[], fromBlock: bigint) {
    if (await this.consumeFailure()) {
      return unknown<{ transfers: ObservedTransfer[]; scannedTo: bigint }>("fake chain lookup failed");
    }
    const wanted = new Set(addresses.map((a) => normalizeAddress(chain, a)));
    const head = await this.tip(chain);
    const transfers = (await this.store.list<Stored>("transfer"))
      .filter((s) => s.chain === chain && !s.vanished && wanted.has(s.to) && BigInt(s.blockNumber) >= fromBlock)
      .map((s) => this.view(s, head));
    return ok({ transfers, scannedTo: head });
  }
}
