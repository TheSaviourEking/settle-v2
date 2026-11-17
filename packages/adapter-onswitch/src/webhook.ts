import type { Chain } from "@settle/contracts";
import type { ProviderHint } from "@settle/ports";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** `x-switch-signature` = hex HMAC-SHA256(service key, raw body bytes). Re-serialised JSON never verifies. */
export function verifyOnSwitchWebhook(raw: Uint8Array, signatureHex: string | undefined, key: string): boolean {
  if (typeof signatureHex !== "string" || !/^[0-9a-fA-F]{64}$/.test(signatureHex)) return false;
  const expected = createHmac("sha256", key).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signatureHex, "hex"));
}

const CHAIN_BY_ASSET_PREFIX: Record<string, Chain> = { base: "base" };

const walletEvent = z.object({
  type: z.literal("receive"),
  asset: z.string(),
  hash: z.string().min(1),
});
const paymentObject = z.object({
  reference: z.string().min(1),
  status: z.string().min(1),
  type: z.enum(["OFFRAMP", "ONRAMP", "SWAP"]),
});

/** Hints say where to look; they never carry an amount to credit. Unrecognised input yields `[]`. */
export function onSwitchWebhookToHints(raw: Uint8Array): ProviderHint[] {
  try {
    const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    const w = walletEvent.safeParse(body);
    if (w.success) {
      const [prefix, token] = w.data.asset.toLowerCase().split(":");
      const chain = prefix === undefined ? undefined : CHAIN_BY_ASSET_PREFIX[prefix];
      if (chain && token === "usdc") return [{ kind: "deposit", chain, txHash: w.data.hash.toLowerCase() }];
      return [];
    }
    const p = paymentObject.safeParse(body);
    if (p.success) return [{ kind: "payment_status", reference: p.data.reference }];
  } catch {
    // hostile or malformed input is simply not a hint
  }
  return [];
}
