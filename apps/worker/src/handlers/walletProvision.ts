import { provisionWallet } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";

export const WALLET_PROVISION_MAX_ATTEMPTS = 10;

export async function walletProvision(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const p = msg.payload;
  const userId = typeof p === "object" && p !== null ? (p as Record<string, unknown>)["userId"] : undefined;
  if (typeof userId !== "string" || userId === "") return failWith("malformed wallet.provision payload", 1);
  const result = await provisionWallet(
    { uow: deps.uow, clock: deps.clock, wallet: deps.wallet, vault: deps.vault, payable: deps.payable },
    userId,
  );
  // "needs_review" is already stored on the user; retrying would not change it.
  if (result === "retry") return failWith("provider did not confirm account creation", WALLET_PROVISION_MAX_ATTEMPTS);
  return complete;
}
