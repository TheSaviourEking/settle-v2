import { normalizeAddress, ok, type ChainAddress } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import { secretHandoff, type WalletManifest, type WalletProvider } from "@settle/ports";
import { createHash } from "node:crypto";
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
      let acct = await store.get<Account>("wallet-account", slot);
      if (!acct) {
        const n = await store.incr("wallet", "counter");
        const hex = createHash("sha256").update(`fake-wallet:${n}`).digest("hex").slice(0, 40);
        acct = {
          providerAccountId: `fake-acct-${n}`,
          addresses: [{ chain: "base", address: normalizeAddress("base", `0x${hex}`) }],
          keyMaterial: `fake-key-${n}`,
        };
        await store.put("wallet-account", slot, acct);
      }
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
