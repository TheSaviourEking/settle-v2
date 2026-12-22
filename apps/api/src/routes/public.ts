import { createIntent, getIntentStatus, getPublicLink, getPublicProfile, publicPricing } from "@settle/application";
import { CreateIntentBody, formatUsd, usd } from "@settle/contracts";
import { Hono } from "hono";
import { ApiError, parseJson, unwrap } from "../middleware/errors.js";
import { limitByIp, RATE } from "../middleware/rateLimit.js";
import { originIfPresent } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

export function publicRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  const read = limitByIp(deps, RATE.publicRead);

  // The public site's fees and limits. Not under /public/, where every name is a username.
  app.get("/pricing", read, async (c) => {
    const p = await publicPricing(deps);
    return c.json({
      feeBps: p.feeBps,
      minUsd: p.minUsd === null ? null : p.minUsd.toString(),
      quoteTtlSeconds: p.quoteTtlSeconds,
      tiers: p.tiers.map((t) => ({ tier: t.tier, dailyUsd: t.dailyUsd.toString(), open: t.open })),
      tier2RequiresBvn: p.tier2RequiresBvn,
    });
  });

  // Exactly the public fields; nothing about contacts, banks or wallets is read.
  app.get("/public/:username", read, async (c) => {
    const p = await getPublicProfile(deps, c.req.param("username"));
    if (!p) throw new ApiError("NOT_FOUND", "Payment page not found");
    return c.json({
      username: p.username,
      displayName: p.displayName,
      verifiedBank: p.verifiedBank,
      // Tier 2 or above, as a boolean: the tier number itself is never shown (D18, pre-flight C22).
      identityVerified: p.identityVerified,
      memberSince: p.memberSince,
      paymentsReceived: p.paymentsReceived,
      markSeed: p.username,
    });
  });

  // Payment pages are on the public site, so that is the only browser address this is accepted from.
  app.post("/public/:username/intents", originIfPresent(deps.env.siteOrigin), limitByIp(deps, RATE.intents), async (c) => {
    const body = await parseJson(c, CreateIntentBody);
    const r = unwrap(
      await createIntent(deps, {
        username: c.req.param("username"),
        payerName: body.payerName,
        amount: usd(BigInt(body.amount)),
        ...(body.slug !== undefined ? { slug: body.slug } : {}),
        ...(body.note !== undefined ? { note: body.note } : {}),
      }),
    );
    return c.json({
      intentId: r.intentId,
      addresses: r.addresses.map((a) => ({ chain: a.chain, address: a.address })),
      expiresAt: r.expiresAt.toISOString(),
    });
  });

  // What a payer's page needs to show a link: nothing about its owner beyond the username in the path.
  app.get("/public/:username/links/:slug", read, async (c) => {
    const l = await getPublicLink(deps, c.req.param("username"), c.req.param("slug"));
    if (!l) throw new ApiError("NOT_FOUND", "Payment link not found");
    return c.json({
      amount: l.amount === null ? null : l.amount.toString(),
      display: l.amount === null ? null : formatUsd(l.amount),
      note: l.note,
      status: l.status,
      expiresAt: l.expiresAt ? l.expiresAt.toISOString() : null,
    });
  });

  // For the payer's page to poll. The id is unguessable; reveals only waiting/received and the serial.
  app.get("/public/intents/:id", read, async (c) => {
    const s = await getIntentStatus(deps, c.req.param("id"));
    if (!s) throw new ApiError("NOT_FOUND", "Not found");
    return c.json(s.receiptSerial === undefined ? { status: s.status } : { status: s.status, receiptSerial: s.receiptSerial });
  });

  return app;
}
