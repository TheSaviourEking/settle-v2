import { createIntent, getIntentStatus, getPublicProfile } from "@settle/application";
import { CreateIntentBody, usd } from "@settle/contracts";
import { Hono } from "hono";
import { ApiError, parseJson, unwrap } from "../middleware/errors.js";
import { limitByIp, RATE } from "../middleware/rateLimit.js";
import { originIfPresent } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

export function publicRoutes(deps: AppDeps, opts: { intentStatus: boolean }): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // Exactly the public fields; nothing about contacts, banks or wallets is read.
  app.get("/public/:username", async (c) => {
    const p = await getPublicProfile(deps, c.req.param("username"));
    if (!p) throw new ApiError("NOT_FOUND", "Payment page not found");
    return c.json({
      username: p.username,
      displayName: p.displayName,
      verifiedBank: true as const,
      memberSince: p.memberSince,
      markSeed: p.username,
    });
  });

  app.post("/public/:username/intents", originIfPresent(deps.env.webOrigin), limitByIp(deps, RATE.intents), async (c) => {
    const body = await parseJson(c, CreateIntentBody);
    const r = unwrap(
      await createIntent(deps, {
        username: c.req.param("username"),
        payerName: body.payerName,
        amount: usd(BigInt(body.amount)),
        ...(body.linkId !== undefined ? { linkId: body.linkId } : {}),
        ...(body.note !== undefined ? { note: body.note } : {}),
      }),
    );
    return c.json({
      intentId: r.intentId,
      addresses: r.addresses.map((a) => ({ chain: a.chain, address: a.address })),
      expiresAt: r.expiresAt.toISOString(),
    });
  });

  // Registered only where the fakes are (see app.ts). Reveals nothing but waiting/received and the serial.
  if (opts.intentStatus) {
    app.get("/public/intents/:id", async (c) => {
      const s = await getIntentStatus(deps, c.req.param("id"));
      if (!s) throw new ApiError("NOT_FOUND", "Not found");
      return c.json(s.receiptSerial === undefined ? { status: s.status } : { status: s.status, receiptSerial: s.receiptSerial });
    });
  }

  return app;
}
