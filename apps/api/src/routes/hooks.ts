import { enqueueDepositHint, enqueuePaymentStatusHint } from "@settle/application";
import { ChainHookBody } from "@settle/contracts";
import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { ApiError, parseWith } from "../middleware/errors.js";
import type { AppDeps, AppEnv } from "../types.js";

const sha256 = (b: Uint8Array | string): Buffer => createHash("sha256").update(b).digest();

/** Constant-time, and independent of length: both sides are hashed first. */
function secretEquals(given: string | undefined, expected: string): boolean {
  if (given === undefined || expected === "") return false;
  return timingSafeEqual(sha256(given), sha256(expected));
}

function parseRawJson(raw: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    throw new ApiError("VALIDATION", "Request body must be valid JSON");
  }
}

/**
 * Webhooks authenticate by signature or shared secret, never by session. Each one is stored as
 * received, then reduced to hints (where to look). A hook never credits anything, and
 * `firstSeenAt` is always the server's clock, never a value from the payload.
 */
export function hookRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.post("/hooks/onswitch", async (c) => {
    const raw = c.get("rawBody");
    const signature = c.req.header("x-switch-signature");
    if (!deps.hooks.verifyOnSwitch(raw, signature)) throw new ApiError("UNAUTHENTICATED", "Invalid signature");

    const hints = deps.hooks.onSwitchHints(raw);
    const now = deps.clock.now();
    await deps.uow.run(async (r) => {
      const webhookId = await r.webhooks.storeInbound({ source: "onswitch", raw, signature: signature ?? null, bodySha256: sha256(raw).toString("hex"), receivedAt: now });
      for (const h of hints) {
        if (h.kind === "deposit") await enqueueDepositHint(r.outbox, { source: "hook", chain: h.chain, txHash: h.txHash, firstSeenAt: now });
        // A payment status change: the worker reads the status itself. A replayed body (already stored) was already routed.
        else if (webhookId !== null) await enqueuePaymentStatusHint(r, { reference: h.reference, webhookId, now });
      }
    });
    return c.json({ received: true as const });
  });

  const { verifyAlchemy, alchemyHints } = deps.hooks;
  if (verifyAlchemy && alchemyHints) {
    app.post("/hooks/alchemy", async (c) => {
      const raw = c.get("rawBody");
      const signature = c.req.header("x-alchemy-signature");
      if (!verifyAlchemy(raw, signature)) throw new ApiError("UNAUTHENTICATED", "Invalid signature");

      // Only chains that are paid on produce hints; anything else is stored and acknowledged.
      const hints = alchemyHints(raw).filter((h) => h.kind === "deposit" && deps.payable.some((p) => p.chain === h.chain));
      const now = deps.clock.now();
      await deps.uow.run(async (r) => {
        await r.webhooks.storeInbound({ source: "alchemy", raw, signature: signature ?? null, bodySha256: sha256(raw).toString("hex"), receivedAt: now });
        for (const h of hints) {
          if (h.kind === "deposit") await enqueueDepositHint(r.outbox, { source: "hook", chain: h.chain, txHash: h.txHash, firstSeenAt: now });
        }
      });
      return c.json({ received: true as const });
    });
  }

  app.post("/hooks/chain", async (c) => {
    if (!secretEquals(c.req.header("x-settle-hook"), deps.env.chainHookSecret)) {
      throw new ApiError("UNAUTHENTICATED", "Invalid hook secret");
    }
    const raw = c.get("rawBody");
    const body = parseWith(ChainHookBody, parseRawJson(raw));
    // Only chains that are paid on: a hint for any other could never credit anything.
    if (!deps.payable.some((p) => p.chain === body.chain)) throw new ApiError("VALIDATION", `Chain ${body.chain} is not supported`);
    const now = deps.clock.now();
    await deps.uow.run(async (r) => {
      const queued = await enqueueDepositHint(r.outbox, { source: "hook", chain: body.chain, txHash: body.txHash, firstSeenAt: now });
      // Throwing rolls the transaction back: a malformed hash leaves nothing behind.
      if (!queued) throw new ApiError("VALIDATION", "Invalid txHash");
      // The shared secret is never stored: only the body.
      await r.webhooks.storeInbound({ source: "chain", raw, signature: null, bodySha256: sha256(raw).toString("hex"), receivedAt: now });
    });
    return c.json({ received: true as const });
  });

  return app;
}
