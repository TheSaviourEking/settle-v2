import type { ProviderHint } from "@settle/ports";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** `x-switch-signature` = hex HMAC-SHA256(service key, raw body bytes). Re-serialised JSON never verifies. */
export function verifyOnSwitchWebhook(raw: Uint8Array, signatureHex: string | undefined, key: string): boolean {
  if (key.length === 0) return false;
  if (typeof signatureHex !== "string" || !/^[0-9a-fA-F]{64}$/.test(signatureHex)) return false;
  const expected = createHmac("sha256", key).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signatureHex, "hex"));
}

const walletEvent = z.object({
  type: z.literal("receive"),
  asset: z.literal("base:usdc"),
  hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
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
      return [{ kind: "deposit", chain: "base", txHash: w.data.hash.toLowerCase() }];
    }
    const p = paymentObject.safeParse(body);
    if (p.success) return [{ kind: "payment_status", reference: p.data.reference }];
  } catch {
    // hostile or malformed input is simply not a hint
  }
  return [];
}
