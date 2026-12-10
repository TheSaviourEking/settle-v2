import {
  normalizeAddress,
  ok,
  rejected,
  unknown,
  type Asset,
  type Chain,
  type Outcome,
  type Usd,
} from "@settle/contracts";
import type { ChainObserver, ObservedTransfer } from "@settle/ports";
import { createRpcClient, DEFAULT_TIMEOUT_MS, type RpcClient } from "./rpc.js";
import { findToken, toUsd, TOKENS } from "./tokens.js";

export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const MAX_BLOCK_RANGE = 2_000n;
export const MAX_ADDRESSES = 50;
/** The most blocks one `transfersTo` call scans, so a large backlog still advances within a poll's deadline. */
export const DEFAULT_MAX_BLOCKS = 10_000n;
/**
 * The poller rescans the last REQUIRED_CONFIRMATIONS blocks (at most 32) on every call, so a window
 * at or below that overlap would never move its cursor. 100 keeps every chain's cursor advancing.
 */
export const MIN_MAX_BLOCKS = 100n;

export interface EvmObserverConfig {
  rpc: Partial<Record<Chain, string>>;
  fetch?: typeof fetch;
  /** Per-request deadline. Defaults to 10 seconds. */
  timeoutMs?: number;
  /** The most blocks one `transfersTo` call scans. Defaults to DEFAULT_MAX_BLOCKS. */
  maxBlocks?: bigint;
}

const HEX_QTY = /^0x[0-9a-fA-F]+$/;
const TOPIC = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const TX_HASH = /^0x[0-9a-f]{64}$/;

type Parsed = { kind: "skip" } | { kind: "bad"; why: string } | { kind: "ok"; transfer: ObservedTransfer };

interface RawLog {
  address?: unknown;
  topics?: unknown;
  data?: unknown;
  blockNumber?: unknown;
  transactionHash?: unknown;
  logIndex?: unknown;
  removed?: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function topicAddress(topic: string): string {
  return `0x${topic.slice(26).toLowerCase()}`;
}

function parseLog(chain: Chain, raw: unknown, head: bigint): Parsed {
  if (!isObj(raw)) return { kind: "bad", why: "log is not an object" };
  const l = raw as RawLog;
  if (l.removed === true) return { kind: "skip" };
  if (!Array.isArray(l.topics) || typeof l.topics[0] !== "string") return { kind: "bad", why: "log without topics" };
  const topics = l.topics as unknown[];
  if (topics[0]?.toString().toLowerCase() !== TRANSFER_TOPIC) return { kind: "skip" };
  // ERC-721 Transfer has the same topic0 with four topics. Not a fungible transfer.
  if (topics.length !== 3) return { kind: "skip" };
  const [, fromT, toT] = topics;
  if (typeof fromT !== "string" || typeof toT !== "string" || !TOPIC.test(fromT) || !TOPIC.test(toT)) {
    return { kind: "bad", why: "malformed Transfer topics" };
  }
  if (
    typeof l.address !== "string" ||
    !/^0x[0-9a-fA-F]{40}$/.test(l.address) ||
    typeof l.transactionHash !== "string" ||
    !TOPIC.test(l.transactionHash) ||
    typeof l.blockNumber !== "string" ||
    !HEX_QTY.test(l.blockNumber) ||
    typeof l.logIndex !== "string" ||
    !HEX_QTY.test(l.logIndex)
  ) {
    return { kind: "bad", why: "malformed log envelope" };
  }
  const tokenContract = normalizeAddress(chain, l.address);
  const token = findToken(chain, tokenContract);
  const dataOk = typeof l.data === "string" && /^0x[0-9a-fA-F]{64}$/.test(l.data);
  if (!dataOk) {
    // A recognised token with unreadable data must not be silently dropped.
    // An unrecognised contract can never be credited, so it must not be able to stall the scan either.
    return token ? { kind: "bad", why: "malformed Transfer data" } : { kind: "skip" };
  }
  const rawAmount = BigInt(l.data as string);
  const blockNumber = BigInt(l.blockNumber);
  const confirmations = head >= blockNumber ? Number(head - blockNumber + 1n) : 0;
  return {
    kind: "ok",
    transfer: {
      chain,
      txHash: normalizeAddress(chain, l.transactionHash),
      logIndex: Number(BigInt(l.logIndex)),
      tokenContract,
      asset: token ? token.asset : null,
      from: topicAddress(fromT),
      to: topicAddress(toT),
      rawAmount,
      amount: token ? toUsd(rawAmount, token.decimals) : null,
      blockNumber,
      confirmations,
    },
  };
}

function parseLogs(chain: Chain, logs: unknown[], head: bigint): Outcome<ObservedTransfer[]> {
  const out: ObservedTransfer[] = [];
  for (const raw of logs) {
    const p = parseLog(chain, raw, head);
    if (p.kind === "bad") return unknown(`eth_getLogs: ${p.why}`);
    if (p.kind === "ok") out.push(p.transfer);
  }
  return ok(out);
}

async function headOf(rpc: RpcClient): Promise<Outcome<bigint>> {
  const r = await rpc.call("eth_blockNumber", []);
  if (r.kind !== "ok") return r;
  if (typeof r.value !== "string" || !HEX_QTY.test(r.value)) return unknown("eth_blockNumber: malformed result");
  return ok(BigInt(r.value));
}

const BALANCE_OF = "0x70a08231";
const BALANCE_WORD = /^0x[0-9a-fA-F]{1,64}$/;
const pad = (address: string) => `0x${"0".repeat(24)}${address.slice(2)}`;
const hex = (n: bigint) => `0x${n.toString(16)}`;

export function createEvmObserver(cfg: EvmObserverConfig): ChainObserver {
  const fetchFn = cfg.fetch ?? globalThis.fetch;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBlocks = cfg.maxBlocks ?? DEFAULT_MAX_BLOCKS;
  if (maxBlocks < MIN_MAX_BLOCKS) throw new RangeError(`maxBlocks must be at least ${MIN_MAX_BLOCKS}`);
  const clients = new Map<Chain, RpcClient>();

  function client(chain: Chain): RpcClient | undefined {
    const cached = clients.get(chain);
    if (cached) return cached;
    const url = cfg.rpc[chain];
    if (!url) return undefined;
    const c = createRpcClient(url, fetchFn, timeoutMs);
    clients.set(chain, c);
    return c;
  }

  return {
    async head(chain) {
      const rpc = client(chain);
      if (!rpc) return rejected("CHAIN_NOT_CONFIGURED", `no RPC configured for ${chain}`);
      return headOf(rpc);
    },

    async transfersInTx(chain, txHash) {
      const rpc = client(chain);
      if (!rpc) return rejected("CHAIN_NOT_CONFIGURED", `no RPC configured for ${chain}`);
      const hash = normalizeAddress(chain, txHash);
      if (!TX_HASH.test(hash)) return rejected("INVALID_TX_HASH", "tx hash must be 32 bytes of hex");

      const receipt = await rpc.call("eth_getTransactionReceipt", [hash]);
      if (receipt.kind !== "ok") return receipt;
      if (receipt.value === null) return ok("not_found" as const);
      if (!isObj(receipt.value) || !Array.isArray(receipt.value.logs)) {
        return unknown("eth_getTransactionReceipt: malformed receipt");
      }
      const rec = receipt.value;
      if (rec.transactionHash !== undefined && String(rec.transactionHash).toLowerCase() !== hash) {
        return unknown("eth_getTransactionReceipt: receipt is for a different transaction");
      }
      const head = await headOf(rpc);
      if (head.kind !== "ok") return head;
      const parsed = parseLogs(chain, rec.logs as unknown[], head.value);
      if (parsed.kind !== "ok") return parsed;
      return ok(parsed.value);
    },

    async txReceipt(chain, txHash) {
      const rpc = client(chain);
      if (!rpc) return rejected("CHAIN_NOT_CONFIGURED", `no RPC configured for ${chain}`);
      const hash = normalizeAddress(chain, txHash);
      if (!TX_HASH.test(hash)) return rejected("INVALID_TX_HASH", "tx hash must be 32 bytes of hex");
      const receipt = await rpc.call("eth_getTransactionReceipt", [hash]);
      if (receipt.kind !== "ok") return receipt;
      if (receipt.value === null) return ok("not_found" as const);
      const rec = receipt.value;
      if (!isObj(rec) || typeof rec.blockNumber !== "string" || !HEX_QTY.test(rec.blockNumber)) {
        return unknown("eth_getTransactionReceipt: malformed receipt");
      }
      if (rec.transactionHash !== undefined && String(rec.transactionHash).toLowerCase() !== hash) {
        return unknown("eth_getTransactionReceipt: receipt is for a different transaction");
      }
      // EIP-658: 0x1 success, 0x0 reverted. Anything else is not an answer.
      if (rec.status !== "0x1" && rec.status !== "0x0") return unknown("eth_getTransactionReceipt: no status");
      const head = await headOf(rpc);
      if (head.kind !== "ok") return head;
      const blockNumber = BigInt(rec.blockNumber);
      const confirmations = head.value >= blockNumber ? Number(head.value - blockNumber + 1n) : 0;
      return ok({ blockNumber, confirmations, status: rec.status === "0x1" ? ("success" as const) : ("reverted" as const) });
    },

    /**
     * Scans `fromBlock..min(head, fromBlock + maxBlocks - 1)` for Transfer logs to `addresses`:
     * a large backlog is worked through over several calls, each one advancing the cursor.
     *
     * `scannedTo` is the last block fully scanned and is never beyond the node's head.
     * It is NOT final: the head can reorg. Callers must rescan with an overlap of at least
     * the chain's required confirmations (cursor = scannedTo - REQUIRED_CONFIRMATIONS), so rescans
     * are expected and idempotent, and must re-check confirmations via `transfersInTx` before crediting.
     * A node whose head is behind `fromBlock - 1` yields `unknown`, never progress.
     */
    async transfersTo(chain, addresses, fromBlock) {
      const rpc = client(chain);
      if (!rpc) return rejected("CHAIN_NOT_CONFIGURED", `no RPC configured for ${chain}`);
      const recipients = [...new Set(addresses.map((a) => normalizeAddress(chain, a)))];
      if (recipients.some((a) => !ADDRESS.test(a))) return rejected("INVALID_ADDRESS", "address must be 20 bytes of hex");
      if (fromBlock < 0n) return rejected("INVALID_FROM_BLOCK", "fromBlock must not be negative");

      const headR = await headOf(rpc);
      if (headR.kind !== "ok") return headR;
      const head = headR.value;
      // Never claim blocks beyond the head as scanned.
      if (fromBlock > head + 1n) return unknown("node head behind cursor");
      if (fromBlock === head + 1n) return ok({ transfers: [], scannedTo: head });

      const groups: string[][] = [];
      for (let i = 0; i < recipients.length; i += MAX_ADDRESSES) groups.push(recipients.slice(i, i + MAX_ADDRESSES));

      const last = fromBlock + maxBlocks - 1n < head ? fromBlock + maxBlocks - 1n : head;
      const transfers: ObservedTransfer[] = [];
      let scannedTo = fromBlock - 1n;
      for (let start = fromBlock; start <= last; start += MAX_BLOCK_RANGE) {
        const end = start + MAX_BLOCK_RANGE - 1n < last ? start + MAX_BLOCK_RANGE - 1n : last;
        for (const group of groups) {
          const r = await rpc.call("eth_getLogs", [
            { fromBlock: hex(start), toBlock: hex(end), topics: [TRANSFER_TOPIC, null, group.map(pad)] },
          ]);
          if (r.kind !== "ok") return r;
          if (!Array.isArray(r.value)) return unknown("eth_getLogs: result is not an array");
          const parsed = parseLogs(chain, r.value, head);
          if (parsed.kind !== "ok") return parsed;
          // A node must not widen the query: keep only recipients we asked for.
          transfers.push(...parsed.value.filter((t) => group.includes(t.to)));
        }
        scannedTo = end;
      }
      return ok({ transfers, scannedTo });
    },

    /**
     * `eth_call balanceOf(address)` at `atBlock` for every enabled token on `chain`, in one JSON-RPC batch.
     * A failed or malformed item leaves that address and token out: an unread balance is never 0.
     */
    async tokenBalances(chain, addresses, atBlock) {
      const rpc = client(chain);
      if (!rpc) return rejected("CHAIN_NOT_CONFIGURED", `no RPC configured for ${chain}`);
      if (addresses.length > MAX_ADDRESSES) return rejected("TOO_MANY_ADDRESSES", `at most ${MAX_ADDRESSES} addresses per call`);
      if (atBlock < 0n) return rejected("INVALID_BLOCK", "atBlock must not be negative");
      const wanted = [...new Set(addresses.map((a) => normalizeAddress(chain, a)))];
      if (wanted.some((a) => !ADDRESS.test(a))) return rejected("INVALID_ADDRESS", "address must be 20 bytes of hex");
      const tokens = TOKENS.filter((t) => t.enabled && t.chain === chain);

      const queries: Array<{ address: string; asset: Asset; decimals: number }> = [];
      const calls: Array<{ method: string; params: unknown[] }> = [];
      for (const address of wanted) {
        for (const t of tokens) {
          queries.push({ address, asset: t.asset, decimals: t.decimals });
          calls.push({
            method: "eth_call",
            params: [{ to: t.contract, data: `${BALANCE_OF}${address.slice(2).padStart(64, "0")}` }, hex(atBlock)],
          });
        }
      }
      const r = await rpc.batch(calls);
      if (r.kind !== "ok") return r;
      const out: Array<{ address: string; asset: Asset; amount: Usd }> = [];
      queries.forEach((q, i) => {
        const item = r.value[i];
        if (!item || !item.ok || typeof item.result !== "string" || !BALANCE_WORD.test(item.result)) return;
        out.push({ address: q.address, asset: q.asset, amount: toUsd(BigInt(item.result), q.decimals) });
      });
      return ok(out);
    },
  };
}
