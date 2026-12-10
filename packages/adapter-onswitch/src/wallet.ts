import {
  normalizeAddress,
  ok,
  parseUsd,
  rejected,
  unknown,
  type Asset,
  type Chain,
  type ChainAddress,
  type Outcome,
  type Usd,
} from "@settle/contracts";
import { secretHandoff, type WalletProvider } from "@settle/ports";
import { z } from "zod";
import { parseProviderUsd, usdToDecimal } from "./amounts.js";
import { ownText } from "./outcomes.js";
import { createTransfer } from "./transfer.js";
import type { Http } from "./http.js";
import type { Logger } from "./http.js";

const NETWORKS: Record<string, Chain> = { BASE: "base", ETHEREUM: "ethereum", BSC: "bsc", SOLANA: "solana" };
const CHAINS = new Set<string>(Object.values(NETWORKS));

/** Addresses keyed by OnSwitch network name (BASE, ETHEREUM, ..., SOLANA). Unknown networks are ignored. */
const addressMap = z.record(z.string());
// private_key is required by the contract but parsed as optional so that its absence is the
// definite WALLET_KEY_MISSING, not an `unknown` schema mismatch.
const created = z.object({ id: z.string().min(1), address: addressMap, private_key: z.string().optional() });
const listItem = z.object({ id: z.string().min(1), name: z.string(), address: addressMap.optional() });
/** `GET /wallets`: a `data.data` page (`{ data, page, limit, total, pages }`) or a bare array. */
const listed = z.union([
  z.array(listItem),
  z.object({
    data: z.array(listItem),
    page: z.number().optional(),
    total: z.number().optional(),
    pages: z.number().optional(),
    next: z.unknown().optional(),
    next_cursor: z.unknown().optional(),
    next_page: z.unknown().optional(),
    has_more: z.boolean().optional(),
  }),
]);

/** True when the page says there are results it did not return (more pages, a cursor, a larger total). */
function hasMore(page: z.infer<typeof listed>): boolean {
  if (Array.isArray(page)) return false;
  const present = (v: unknown) => v !== undefined && v !== null && v !== "" && v !== false;
  if (page.total !== undefined && page.total > page.data.length) return true;
  if (page.pages !== undefined && page.pages > (page.page ?? 1)) return true;
  return page.has_more === true || present(page.next) || present(page.next_cursor) || present(page.next_page);
}
const fetched = z.object({ id: z.string().min(1), address: addressMap });
// Numbers arrive as source text (numbersAsStrings): the fee is parsed exactly, never as a float.
const feeData = z.object({ estimated_fee: z.string().regex(/^\d+(\.\d+)?$/) });
const exported = z.object({ private_key: z.string().optional() });
const balance = z.object({
  breakdown: z.array(z.object({ id: z.string(), balance: z.union([z.string(), z.number()]) })),
});

/** Why a read failed, for evidence. A provider's rejection text is never forwarded. */
const why = (o: { kind: "rejected"; code: string } | { kind: "unknown"; evidence: string }): string =>
  o.kind === "unknown" ? o.evidence : `refused (${o.code})`;

function toAddresses(map: Record<string, string>): ChainAddress[] {
  const out: ChainAddress[] = [];
  for (const [network, address] of Object.entries(map)) {
    const chain = NETWORKS[network];
    if (chain && address) out.push({ chain, address: normalizeAddress(chain, address) });
  }
  return out;
}

export function createWallet(http: Http, log: Logger, callbackUrl: string): WalletProvider {
  const manifest: WalletProvider["manifest"] = {
    provider: "onswitch",
    receive: [{ chain: "base", assets: ["USDC"] }],
    // `/wallet/create` itself has no idempotency. Retrying is safe because createAccount adopts by
    // name: a wallet already labelled for this user is found with `GET /wallets?name=` and its key
    // re-fetched with `/wallet/export`, so a create that timed out is adopted, never duplicated.
    createAccountRetrySafe: true,
    transferRetrySafe: false,
  };
  // Every modelled address is returned; the manifest only says which chains payers are shown.
  return {
    manifest,

    // From the documented shape: POST /wallet/fee { wallet_id, amount, asset } -> { estimated_fee }.
    // The docs list no recipient, so `to` is not sent. Read-only: a 400 is the only verdict.
    async estimateFee({ providerAccountId, asset, amount }) {
      if (amount <= 0n) return rejected("INVALID_AMOUNT", "amount must be positive");
      const r = await http.request({
        method: "POST",
        path: "/wallet/fee",
        body: { wallet_id: providerAccountId, amount: usdToDecimal(amount), asset },
        schema: feeData,
        rejectCode: "FEE_UNAVAILABLE",
        rejectOnlyStatuses: [400],
        numbersAsStrings: true,
      });
      if (r.kind !== "ok") return ownText(r);
      const fee = parseProviderUsd(r.value.estimated_fee);
      if (fee === undefined) return unknown("estimated fee is not an exact micro-dollar value");
      return ok(fee);
    },

    async createAccount({ label }) {
      // 1. Look up by name. A lookup that fails in any way is `unknown`: it must never fall through
      // to a create, or a wallet we could not see would be duplicated.
      const found = await http.request({ method: "GET", path: "/wallets", query: { name: label }, schema: listed });
      if (found.kind !== "ok") return unknown(`wallet lookup by name failed: ${why(found)}`);
      // The filter's matching rules are undocumented: only an exact name counts.
      const matches = (Array.isArray(found.value) ? found.value : found.value.data).filter((w) => w.name === label);
      if (matches.length > 1) {
        log.error("onswitch.wallet_duplicate_name", { count: matches.length, ids: matches.map((w) => w.id) });
        return rejected("WALLET_DUPLICATE_NAME", `${matches.length} provider wallets share this label`);
      }
      // Only the first page is read. If the provider says there is more and this page has no exact
      // match, the wallet may be on a later page: creating now could duplicate it.
      const page = found.value;
      if (matches.length === 0 && !Array.isArray(page) && hasMore(page)) {
        // Page metadata only: never names, ids or the cursor itself.
        log.warn("onswitch.wallet_lookup_partial_page", {
          returned: page.data.length,
          page: page.page,
          total: page.total,
          pages: page.pages,
          hasCursor: [page.next, page.next_cursor, page.next_page].some((v) => v !== undefined && v !== null && v !== "") || page.has_more === true,
        });
        return unknown("wallet lookup by name returned a partial page without a match");
      }

      const match = matches[0];
      if (match) {
        // 2. Adopt: addresses from the list item, or from the wallet itself, then the key via export.
        let addressSource = match.address;
        if (addressSource === undefined || Object.keys(addressSource).length === 0) {
          const w = await http.request({ method: "GET", path: `/wallet/${encodeURIComponent(match.id)}`, schema: fetched });
          if (w.kind !== "ok") return unknown(`adopted wallet read failed: ${why(w)}`);
          if (w.value.id !== match.id) return unknown("adopted wallet read returned another wallet");
          addressSource = w.value.address;
        }
        const e = await http.request({ method: "POST", path: "/wallet/export", body: { wallet_id: match.id }, schema: exported });
        // The provider's own message is dropped: on a key-bearing call it could echo the key back.
        if (e.kind === "rejected") return rejected(e.code, "wallet export was refused");
        if (e.kind !== "ok") return e;
        // Wrap the key before anything else can see it.
        if (!e.value.private_key) return rejected("WALLET_KEY_MISSING", "export returned no private key");
        const key = secretHandoff(e.value.private_key);
        const addresses = toAddresses(addressSource);
        // A wallet a timed-out or racing create left behind: ops can match it against provider-side orphans.
        log.info("onswitch.wallet_adopted", { providerAccountId: match.id });
        return ok({ providerAccountId: match.id, addresses, key });
      }

      // 3. None: create, registering our webhook.
      const r = await http.request({
        method: "POST",
        path: "/wallet/create",
        body: { name: label, callback_url: callbackUrl },
        schema: created,
      });
      if (r.kind === "rejected") return rejected(r.code, "wallet create was refused");
      if (r.kind !== "ok") return r;
      if (!r.value.private_key) return rejected("WALLET_KEY_MISSING", "create returned no private key");
      const key = secretHandoff(r.value.private_key);
      const addresses = toAddresses(r.value.address);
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

    transfer: createTransfer(http, log),
  };
}
