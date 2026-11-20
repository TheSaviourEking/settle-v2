import { normalizeAddress, ok, rejected, unknown, usd, type ChainAddress, type Usd } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import { secretHandoff, type WalletManifest, type WalletProvider } from "@settle/ports";
import { createHash } from "node:crypto";
import { fakeEvmKey } from "./evmKey.js";
import type { FakeChain } from "./fakeChain.js";
import { storeFor, type FakeStore } from "./store.js";

type Account = { providerAccountId: string; addresses: ChainAddress[]; keyMaterial: string };

export const FAKE_WALLET_MANIFEST: WalletManifest = {
  provider: "fake",
  receive: [{ chain: "base", assets: ["USDC"] }],
  createAccountRetrySafe: true,
  transferRetrySafe: false,
};

/** What the fake wallet records for every transfer that moved money, keyed by recipient address. */
export type FakeTransferRecord = { providerAccountId: string; amount: string; txHash: string };
/** The network fee every fake transfer carries: above the $0.05 estimate, below the $0.10 minimum buffer. */
export const FAKE_NETWORK_FEE: Usd = usd(60_000n);
export const FAKE_ESTIMATED_FEE: Usd = usd(50_000n);
/** Where the fake network fee goes. No fake wallet owns it (their addresses are derived from random keys). */
export const FAKE_FEE_SINK = "0x00000000000000000000000000000000000fee00";
export const FAKE_TRANSFER_NS = "wallet-transfer";

/** The cents of a USD amount, e.g. 10_660000n micro-units ($10.66) is 66. Selects the magic amounts. */
export const centsOf = (amount: Usd): number => Number((amount / 10_000n) % 100n);

/**
 * `store` is shared with the fake offramp so it can see deposits arrive. With a `chain` (on the same
 * store) every transfer that moved money also shows up there as a confirmed transfer to the recipient.
 * Magic amounts: cents .77 moves the money but returns `unknown`; .78 returns `unknown` and moves nothing.
 */
export function createFakeWallet(opts: { db?: Db; store?: FakeStore; chain?: FakeChain } = {}): WalletProvider {
  const store = opts.store ?? storeFor(opts.db);
  return {
    manifest: FAKE_WALLET_MANIFEST,
    async createAccount({ userId, label }) {
      const slot = `${userId}:${label}`;
      // The counter value is allocated before the insert; a losing racer leaves a gap.
      const n = await store.incr("wallet", "counter");
      // A real secp256k1 key: every EVM chain shares its address. Solana stays synthetic.
      const { key: keyMaterial, address: evm } = fakeEvmKey();
      const solana = `FakeSol${createHash("sha256").update(`fake-wallet:${n}`).digest("hex").slice(0, 32)}`;
      const addresses = FAKE_WALLET_MANIFEST.receive.map(({ chain }) => ({
        chain,
        address: normalizeAddress(chain, chain === "solana" ? solana : evm),
      }));
      // A losing racer's key is discarded with its counter value: the stored winner is returned.
      const acct = await store.putIfAbsent<Account>("wallet-account", slot, {
        providerAccountId: `fake-acct-${n}`,
        addresses,
        keyMaterial,
      });
      // So a transfer can find the sender's own address from the account id.
      await store.put("wallet-account-base", acct.providerAccountId, acct.addresses.find((a) => a.chain === "base")?.address ?? null);
      return ok({
        providerAccountId: acct.providerAccountId,
        addresses: acct.addresses,
        key: secretHandoff(acct.keyMaterial),
      });
    },
    async balances() {
      return ok([]);
    },
    async transfer({ providerAccountId, to, amount }) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(to)) return rejected("INVALID_ADDRESS", "recipient is not a valid base address");
      // An unknown account is refused before any chain write, so nothing has moved.
      const own = await store.get<string | null>("wallet-account-base", providerAccountId);
      if (!own) return rejected("UNKNOWN_ACCOUNT", "no such wallet account");
      const cents = centsOf(amount);
      if (cents === 78) return unknown("fake transfer outcome unknown (money not moved)");
      const n = await store.incr("wallet", "transfer-counter");
      const txHash = `0x${createHash("sha256").update(`fake-transfer:${n}`).digest("hex")}`;
      const recipient = normalizeAddress("base", to);
      const record: FakeTransferRecord = { providerAccountId, amount: String(amount), txHash };
      await store.put(FAKE_TRANSFER_NS, recipient, record);
      if (opts.chain) {
        const from = { from: own };
        const principal = await opts.chain.emit({ to: recipient, amount, txHash, ...from });
        // The network fee rides in the same tx and block, right after the principal.
        await opts.chain.emit({ to: FAKE_FEE_SINK, amount: FAKE_NETWORK_FEE, txHash, logIndex: 1, blockNumber: principal.blockNumber, ...from });
        await opts.chain.confirm(txHash, 12);
      }
      if (cents === 77) return unknown("fake transfer outcome unknown (money moved)");
      return ok({ providerRef: `fake-transfer-${n}`, txHash, feeUsd: null });
    },
    async estimateFee() {
      return ok(FAKE_ESTIMATED_FEE);
    },
  };
}
