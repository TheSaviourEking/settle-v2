import { cashoutOptions, createQuote } from "@settle/application";
import { CashoutQuoteBody, formatNgn, formatUsd, usd } from "@settle/contracts";
import { Hono } from "hono";
import { parseJson, unwrap } from "../middleware/errors.js";
import { limitByUser, RATE } from "../middleware/rateLimit.js";
import { requireSession } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

/** The owner comes from the session. Money is micro-USD and kobo as strings, with display text beside it. */
export function cashoutRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const session = requireSession(deps);

  app.get("/cashout/options", session, async (c) => {
    const o = unwrap(await cashoutOptions(deps, c.get("userId")));
    return c.json({
      bankAccounts: o.bankAccounts,
      tier: o.tier,
      dailyUsd: o.dailyUsd.toString(),
      usedTodayUsd: o.usedTodayUsd.toString(),
      remainingUsd: o.remainingUsd.toString(),
      minUsd: o.minUsd.toString(),
      display: { dailyUsd: formatUsd(o.dailyUsd), remainingUsd: formatUsd(o.remainingUsd), minUsd: formatUsd(o.minUsd) },
      feeBps: o.feeBps,
      paused: o.paused,
      moneyOutLockedUntil: o.moneyOutLockedUntil ? o.moneyOutLockedUntil.toISOString() : null,
    });
  });

  app.post("/cashout/quotes", session, limitByUser(deps, RATE.cashout), async (c) => {
    const body = await parseJson(c, CashoutQuoteBody);
    const q = unwrap(await createQuote(deps, c.get("userId"), { amountUsd: usd(BigInt(body.amountUsd)), bankAccountId: body.bankAccountId }));
    return c.json({
      id: q.id,
      amountUsd: q.amountUsd.toString(),
      feeUsd: q.feeUsd.toString(),
      feeBps: q.feeBps,
      effectiveRate: q.effectiveRate,
      ngnGross: q.ngnGross.toString(),
      feeNgn: q.feeNgn.toString(),
      ngnNet: q.ngnNet.toString(),
      display: {
        amountUsd: formatUsd(q.amountUsd),
        feeUsd: formatUsd(q.feeUsd),
        ngnGross: formatNgn(q.ngnGross),
        feeNgn: formatNgn(q.feeNgn),
        ngnNet: formatNgn(q.ngnNet),
      },
      expiresAt: q.expiresAt.toISOString(),
      bank: q.bank,
    });
  });

  return app;
}
