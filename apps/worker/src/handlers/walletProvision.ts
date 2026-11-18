import { provisionWallet } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";

export const WALLET_PROVISION_MAX_ATTEMPTS = 10;

const userIdOf = (msg: OutboxMessage): string | undefined => {
  const p = msg.payload;
  const userId = typeof p === "object" && p !== null ? (p as Record<string, unknown>)["userId"] : undefined;
  return typeof userId === "string" && userId !== "" ? userId : undefined;
};

/**
 * A wallet.provision that ran out of attempts leaves the user flagged for review, never stuck at
 * pending. setWalletStatus never overwrites ready, so a wallet stored meanwhile wins.
 */
export async function walletProvisionDead(deps: WorkerDeps, msg: OutboxMessage): Promise<void> {
  const userId = userIdOf(msg);
  if (userId === undefined) return;
  await deps.uow.run((r) => r.accounts.setWalletStatus(userId, "needs_review"));
}

export async function walletProvision(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const userId = userIdOf(msg);
  if (userId === undefined) return failWith("malformed wallet.provision payload", 1);
  const result = await provisionWallet(
    { uow: deps.uow, clock: deps.clock, wallet: deps.wallet, vault: deps.vault, payable: deps.payable },
    userId,
  );
  // "needs_review" is already stored on the user; retrying would not change it.
  if (result === "retry") return failWith("provider did not confirm account creation", WALLET_PROVISION_MAX_ATTEMPTS);
  return complete;
}
