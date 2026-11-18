import type { Chain } from "@settle/contracts";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";

export const ADDRESS_WATCH_MAX_ATTEMPTS = 10;

const CHAINS: ReadonlyArray<string> = ["base", "ethereum", "bsc", "solana"];

/**
 * Registers a new wallet address with the indexer so its deposits are pushed as hints.
 * The poller stays the source of truth: a dead-letter here only degrades latency, never correctness.
 * Re-adding a watched address is a no-op upstream, so retries are safe.
 */
export async function addressWatch(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const p = typeof msg.payload === "object" && msg.payload !== null ? (msg.payload as Record<string, unknown>) : {};
  const { chain, address } = p;
  if (typeof chain !== "string" || !CHAINS.includes(chain) || typeof address !== "string" || address === "") {
    return failWith("malformed address.watch payload", 1);
  }
  const r = await deps.watcher.watch(chain as Chain, [address]);
  if (r.kind === "ok") return complete;
  // Only the code is stored: never vendor text.
  if (r.kind === "rejected") return failWith(`watch rejected: ${r.code.slice(0, 60)}`, 1);
  return failWith("watch outcome unknown", ADDRESS_WATCH_MAX_ATTEMPTS);
}
