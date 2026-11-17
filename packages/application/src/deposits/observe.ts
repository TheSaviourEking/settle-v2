import type { Chain } from "@settle/contracts";
import { REQUIRED_CONFIRMATIONS } from "@settle/domain";
import type { ChainObserver, Clock, UnitOfWork } from "@settle/ports";
import { enqueueDepositHint } from "./recordDeposit.js";

export type PollDeps = { uow: UnitOfWork; clock: Clock; observer: ChainObserver };

/**
 * Scans `chain` for transfers to any known deposit address and enqueues a `deposit.hint` per
 * transaction (keyed `{chain}:{txHash}`, so rescans never duplicate). Hints carry no amounts:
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
  const txHashes = [...new Set(scan.value.transfers.filter((x) => x.chain === chain).map((x) => x.txHash))];
  const firstSeenAt = deps.clock.now();

  let hinted = 0;
  await deps.uow.run(async (r) => {
    for (const txHash of txHashes) {
      if (await enqueueDepositHint(r.outbox, { chain, txHash, firstSeenAt })) hinted++;
    }
    await r.deposits.advanceCursor(chain, next);
  });
  return { hinted, cursor: next };
}
