import { normalizeAddress, type Asset, type Chain } from "@settle/contracts";
import { holder } from "@settle/domain";
import type { Clock, KeyVault, UnitOfWork, WalletProvider } from "@settle/ports";

export type ProvisionDeps = {
  uow: UnitOfWork;
  clock: Clock;
  wallet: WalletProvider;
  vault: KeyVault;
  /** Chains deposits are accepted on: each gets an `address.watch` once the wallet is ready. */
  payable: ReadonlyArray<{ chain: Chain; asset: Asset }>;
};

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

  // A stable per-user label: adopt-by-name providers find a wallet a timed-out create left behind.
  const created = await deps.wallet.createAccount({ userId, label: `settle-${userId}` });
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
  const evmAddress = normalizeAddress("base", base.address);
  // One key, one EVM address: an EVM address the escrowed key does not control would take deposits
  // we could not recover. Solana has its own key and is not escrowed here.
  if (addresses.some((a) => a.chain !== "solana" && normalizeAddress(a.chain, a.address) !== evmAddress)) return review();

  let escrow: "ok" | "rejected" | "unknown" = "rejected";
  try {
    // The ref names the address as well as the account. Escrow keeps the first envelope per ref, and
    // the vault checks the key derives this address, so a ref can only ever hold this address's key:
    // racers that were handed different keys for one account cannot shadow each other's envelope.
    const ref = `wallet:${providerAccountId}:${evmAddress}`;
    escrow = (await deps.vault.escrow(ref, key, { evmAddress })).kind;
  } catch {
    escrow = "rejected";
  }
  // unknown (a transient database error) is retried: the provider adopts the wallet by name and the
  // first envelope per ref wins, so a retry escrows the same wallet's key. Unless a retry could create
  // a second provider account.
  if (escrow === "unknown") return deps.wallet.manifest.createAccountRetrySafe ? "retry" : review();
  if (escrow !== "ok") return review();

  const provider = deps.wallet.manifest.provider;
  try {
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
      // Same transaction as "ready": the watch exists exactly when the wallet does.
      for (const chain of new Set(deps.payable.map((p) => p.chain))) {
        const address = addresses.find((a) => a.chain === chain)?.address;
        if (address === undefined) continue;
        const a = normalizeAddress(chain, address);
        await r.outbox.enqueue({ topic: "address.watch", key: `watch:${chain}:${a}`, payload: { chain, address: a } });
      }
    });
  } catch (e) {
    // A concurrent provision stored this user's wallet first, with its own key escrowed under its
    // own ref. Ours is refused rather than appended (insertWallet); a re-run sees the stored wallet.
    const after = await deps.uow.run((r) => r.accounts.getWalletTarget(userId));
    if (after?.hasWallet) return "retry";
    throw e;
  }
  return "ready";
}
