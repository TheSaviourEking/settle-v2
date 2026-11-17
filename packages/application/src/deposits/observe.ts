import type { Chain } from "@settle/contracts";
import { REQUIRED_CONFIRMATIONS } from "@settle/domain";
import type { ChainObserver, Clock, UnitOfWork } from "@settle/ports";
import { enqueueDepositHint } from "./recordDeposit.js";

export type PollDeps = { uow: UnitOfWork; clock: Clock; observer: ChainObserver };

/**
 * Scans `chain` for transfers to any known deposit address and enqueues a `deposit.hint` per
 * transaction and block (keyed `poll:{chain}:{txHash}:{blockNumber}`, so rescans never duplicate). Hints carry no amounts:
 * `handleDepositHint` re-reads the transaction before crediting.
 *
 * The cursor starts at `startBlock - 1` (the deploy block; never 0) and advances to
 * max(cursor, scannedTo - REQUIRED_CONFIRMATIONS[chain]), so every scan re-covers the blocks that
 * could still reorg. It never moves backwards, and stays put when the observer is inconclusive.
 * Hints and the cursor commit together.
 */
export async function pollDeposits(
  deps: PollDeps,
  chain: Chain,
  opts: { startBlock: bigint },
): Promise<{ hinted: number; cursor: bigint } | "unknown"> {
  if (opts.startBlock < 1n) throw new RangeError("startBlock must be at least 1 (the deploy block)");
  const { current, addresses } = await deps.uow.run(async (r) => ({
    current: (await r.deposits.cursor(chain)) ?? opts.startBlock - 1n,
    addresses: await r.deposits.addressesOn(chain),
  }));

  const scan = await deps.observer.transfersTo(chain, addresses, current + 1n);
  if (scan.kind !== "ok") return "unknown";

  const behind = scan.value.scannedTo - BigInt(REQUIRED_CONFIRMATIONS[chain]);
  const next = behind > current ? behind : current;
  // One hint per (tx, block): a tx re-mined at another block after a reorg is a new sighting.
  const sightings = new Map<string, { txHash: string; blockNumber: bigint }>();
  for (const x of scan.value.transfers) {
    if (x.chain === chain) sightings.set(`${x.txHash}:${x.blockNumber}`, { txHash: x.txHash, blockNumber: x.blockNumber });
  }
  const firstSeenAt = deps.clock.now();

  let hinted = 0;
  await deps.uow.run(async (r) => {
    for (const s of sightings.values()) {
      if (await enqueueDepositHint(r.outbox, { source: "poll", chain, ...s, firstSeenAt })) hinted++;
    }
    await r.deposits.advanceCursor(chain, next);
  });
  return { hinted, cursor: next };
}
