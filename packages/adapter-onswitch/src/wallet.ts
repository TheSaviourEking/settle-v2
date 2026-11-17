import {
  normalizeAddress,
  ok,
  parseUsd,
  unknown,
  type Asset,
  type Chain,
  type ChainAddress,
  type Outcome,
  type Usd,
} from "@settle/contracts";
import { secretHandoff, type WalletProvider } from "@settle/ports";
import { z } from "zod";
import type { Http } from "./http.js";
import type { Logger } from "./http.js";

const NETWORKS: Record<string, Chain> = { BASE: "base", ETHEREUM: "ethereum", BSC: "bsc", SOLANA: "solana" };
const CHAINS = new Set<string>(Object.values(NETWORKS));

const created = z.object({
  id: z.string().min(1),
  address: z.record(z.string()),
  private_key: z.string().min(1).optional(),
});
const balance = z.object({
  breakdown: z.array(z.object({ id: z.string(), balance: z.union([z.string(), z.number()]) })),
});

export function createWallet(http: Http, log: Logger): WalletProvider {
  const manifest: WalletProvider["manifest"] = {
    provider: "onswitch",
    receive: [{ chain: "base", assets: ["USDC"] }],
    createAccountRetrySafe: true,
  };
  // The WalletProvider contract returns addresses only on chains the manifest declares.
  const declared = new Set<Chain>(manifest.receive.map((x) => x.chain));
  return {
    manifest,

    async createAccount({ label }) {
      const r = await http.request({ method: "POST", path: "/wallet/create", body: { name: label }, schema: created });
      if (r.kind !== "ok") return r;
      // Wrap the key before anything else can see it.
      const key = r.value.private_key === undefined ? null : secretHandoff(r.value.private_key);
      const addresses: ChainAddress[] = [];
      for (const [network, address] of Object.entries(r.value.address)) {
        const chain = NETWORKS[network];
        if (chain && declared.has(chain) && address) addresses.push({ chain, address: normalizeAddress(chain, address) });
      }
      log.info("onswitch.wallet_created", { providerAccountId: r.value.id, chains: addresses.map((a) => a.chain) });
      return ok({ providerAccountId: r.value.id, addresses, key });
    },

    async balances(providerAccountId): Promise<Outcome<Array<{ chain: Chain; asset: Asset; amount: Usd }>>> {
      const r = await http.request({
        method: "GET",
        path: `/wallet/${encodeURIComponent(providerAccountId)}/balance`,
        schema: balance,
        numbersAsStrings: true,
      });
      if (r.kind !== "ok") return r;
      const out: Array<{ chain: Chain; asset: Asset; amount: Usd }> = [];
      for (const entry of r.value.breakdown) {
        // breakdown[] also lists ETH/SOL gas tokens: only :usdc and :usdt entries are money.
        const m = /^([a-z0-9]+):(usdc|usdt)$/.exec(entry.id);
        const network = m?.[1];
        if (!m || network === undefined || !CHAINS.has(network)) continue;
        let amount: Usd;
        try {
          amount = parseUsd(String(entry.balance));
        } catch {
          return unknown(`balance for ${entry.id} is not a plain decimal`);
        }
        out.push({ chain: network as Chain, asset: m[2] === "usdc" ? "USDC" : "USDT", amount });
      }
      return ok(out);
    },
  };
}
