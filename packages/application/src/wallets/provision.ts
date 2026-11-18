import { normalizeAddress } from "@settle/contracts";
import { holder } from "@settle/domain";
import type { Clock, KeyVault, UnitOfWork, WalletProvider } from "@settle/ports";

export type ProvisionDeps = { uow: UnitOfWork; clock: Clock; wallet: WalletProvider; vault: KeyVault };

/**
 * Creates the user's deposit wallet. The key goes to the vault before anything is stored: if it
 * cannot be held (or does not control the wallet's base address), no wallet rows exist and the
 * user is flagged for review. Safe to re-run.
 */
export async function provisionWallet(deps: ProvisionDeps, userId: string): Promise<"ready" | "retry" | "needs_review"> {
  const target = await deps.uow.run((r) => r.accounts.getWalletTarget(userId));
  if (!target) throw new Error(`Unknown user ${userId}`);
  // A stored wallet wins over the status flag: never create a second provider account.
  if (target.walletStatus === "ready" || target.hasWallet) return "ready";

  const review = async (): Promise<"needs_review"> => {
    await deps.uow.run((r) => r.accounts.setWalletStatus(userId, "needs_review"));
    return "needs_review";
  };

  const created = await deps.wallet.createAccount({ userId, label: target.username });
  if (created.kind === "unknown") {
    // A retry could create a duplicate account unless the provider says it is safe.
    return deps.wallet.manifest.createAccountRetrySafe ? "retry" : review();
  }
  if (created.kind === "rejected") return review();
  const { providerAccountId, addresses, key } = created.value;
  if (!key) return review(); // an account whose key we do not hold is not usable
  // The vault checks the key controls this address before holding it (ADR 0006, D2).
  const base = addresses.find((a) => a.chain === "base");
  if (!base) return review();

  let escrowed = false;
  try {
    const expect = { evmAddress: normalizeAddress("base", base.address) };
    escrowed = (await deps.vault.escrow(`wallet:${providerAccountId}`, key, expect)).kind === "ok";
  } catch {
    escrowed = false;
  }
  if (!escrowed) return review();

  const provider = deps.wallet.manifest.provider;
  await deps.uow.run(async (r) => {
    await r.accounts.insertWallet({
      userId,
      provider,
      providerAccountId,
      addresses: addresses.map((a) => ({ chain: a.chain, address: normalizeAddress(a.chain, a.address) })),
      now: deps.clock.now(),
    });
    await r.ledger.ensureAccount(holder(provider, providerAccountId, "USDC"), "holder");
    await r.ledger.ensureAccount(holder(provider, providerAccountId, "USDT"), "holder");
    await r.accounts.setWalletStatus(userId, "ready");
  });
  return "ready";
}
