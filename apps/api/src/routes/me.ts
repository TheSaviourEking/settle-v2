import { getMe, getPrivacy, recoveryCheckup, setPrivacy } from "@settle/application";
import { formatUsd, PrivacyBody } from "@settle/contracts";
import { Hono } from "hono";
import { ApiError, parseJson, unwrap } from "../middleware/errors.js";
import { requireSession } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

export function meRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // The user id comes from the session and nowhere else.
  app.get("/me", requireSession(deps), async (c) => {
    const me = await getMe(deps, c.get("userId"));
    if (!me) throw new ApiError("UNAUTHENTICATED", "Sign in to continue");
    return c.json({
      username: me.username,
      displayName: me.displayName,
      tier: me.tier,
      walletStatus: me.walletStatus,
      balance: me.balance.toString(),
      display: formatUsd(me.balance),
      canWithdraw: me.canWithdraw,
      frozen: me.frozen,
      locked: me.locked,
      moneyOutLockedUntil: me.moneyOutLockedUntil ? me.moneyOutLockedUntil.toISOString() : null,
      paused: { sends: me.paused.sends, payouts: me.paused.payouts },
    });
  });

  // Settings > Recovery "They're all still mine": when the person last confirmed their contacts.
  app.post("/me/recovery-checkup", requireSession(deps), async (c) => {
    const r = unwrap(await recoveryCheckup(deps, c.get("userId")));
    return c.json({ checkedAt: r.checkedAt.toISOString() });
  });

  // What the public profile shows about the person (Settings > Privacy). Both default to shown.
  app.get("/me/privacy", requireSession(deps), async (c) => {
    const p = await getPrivacy(deps, c.get("userId"));
    if (!p) throw new ApiError("UNAUTHENTICATED", "Sign in to continue");
    return c.json({ showMemberSince: p.showMemberSince, showPaymentsReceived: p.showPaymentsReceived });
  });

  app.patch("/me/privacy", requireSession(deps), async (c) => {
    const body = await parseJson(c, PrivacyBody);
    const p = await setPrivacy(deps, c.get("userId"), {
      ...(body.showMemberSince !== undefined ? { showMemberSince: body.showMemberSince } : {}),
      ...(body.showPaymentsReceived !== undefined ? { showPaymentsReceived: body.showPaymentsReceived } : {}),
    });
    if (!p) throw new ApiError("UNAUTHENTICATED", "Sign in to continue");
    return c.json({ showMemberSince: p.showMemberSince, showPaymentsReceived: p.showPaymentsReceived });
  });

  return app;
}
