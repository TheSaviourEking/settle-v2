import { newId } from "@settle/contracts";
import type { WebhookRepo } from "@settle/ports";
import type { Tx } from "../db.js";
import { inboundWebhooks } from "../schema/index.js";

export function createWebhookRepo(tx: Tx): WebhookRepo {
  return {
    async storeInbound({ source, raw, signature, bodySha256, receivedAt }) {
      const rows = await tx
        .insert(inboundWebhooks)
        .values({ id: newId(), source, raw, signature, bodySha256, receivedAt })
        .onConflictDoNothing({ target: inboundWebhooks.bodySha256 })
        .returning({ id: inboundWebhooks.id });
      return rows[0]?.id ?? null;
    },
  };
}
