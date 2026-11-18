import type { ProviderHint } from "@settle/ports";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** `x-alchemy-signature` = hex HMAC-SHA256(signing key, raw body bytes). Re-serialised JSON never verifies. */
export function verifyAlchemyWebhook(raw: Uint8Array, signatureHex: string | undefined, signingKey: string): boolean {
  if (signingKey.length === 0) return false;
  if (typeof signatureHex !== "string" || !/^[0-9a-fA-F]{64}$/.test(signatureHex)) return false;
  const expected = createHmac("sha256", signingKey).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signatureHex, "hex"));
}

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

const addressActivity = z.object({
  type: z.literal("ADDRESS_ACTIVITY"),
  event: z.object({
    network: z.string(),
    activity: z.array(z.object({ hash: z.unknown() }).passthrough()),
  }),
});

const CHAINS: Record<string, "base"> = { BASE_MAINNET: "base" };

/**
 * Hints say where to look; they never carry an amount to credit. One deposit hint per distinct
 * transaction hash. Other networks, other event types and malformed input yield `[]`.
 */
export function alchemyWebhookToHints(raw: Uint8Array): ProviderHint[] {
  try {
    const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    const parsed = addressActivity.safeParse(body);
    if (!parsed.success) return [];
    const chain = CHAINS[parsed.data.event.network];
    if (chain === undefined) return [];
    const seen = new Set<string>();
    for (const a of parsed.data.event.activity) {
      if (typeof a.hash === "string" && TX_HASH.test(a.hash)) seen.add(a.hash.toLowerCase());
    }
    return [...seen].map((txHash) => ({ kind: "deposit" as const, chain, txHash }));
  } catch {
    // hostile or malformed input is simply not a hint
    return [];
  }
}
