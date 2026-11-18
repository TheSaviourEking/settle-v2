import { normalizeAddress, ok, type ChainAddress } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import { secretHandoff, type WalletManifest, type WalletProvider } from "@settle/ports";
import { createHash } from "node:crypto";
import { fakeEvmKey } from "./evmKey.js";
import { storeFor } from "./store.js";

type Account = { providerAccountId: string; addresses: ChainAddress[]; keyMaterial: string };

export const FAKE_WALLET_MANIFEST: WalletManifest = {
  provider: "fake",
  receive: [{ chain: "base", assets: ["USDC"] }],
  createAccountRetrySafe: true,
};

export function createFakeWallet(opts: { db?: Db } = {}): WalletProvider {
  const store = storeFor(opts.db);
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
      return ok({
        providerAccountId: acct.providerAccountId,
        addresses: acct.addresses,
        key: secretHandoff(acct.keyMaterial),
      });
    },
    async balances() {
      return ok([]);
    },
  };
}
