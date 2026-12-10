import { confirmTransfer, getTransfer, quoteSend, transferStatus } from "@settle/application";
import { formatUsd, SendQuoteBody, TransferConfirmBody, usd } from "@settle/contracts";
import type { TransferView } from "@settle/application";
import { Hono } from "hono";
import { parseJson, unwrap } from "../middleware/errors.js";
import { limitByUser, RATE } from "../middleware/rateLimit.js";
import { requireSession } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

/** A transfer as the person sees it. Shared by sends and withdrawals: no full address, hash or provider detail. */
export const transferJson = (t: TransferView) => ({
  id: t.id,
  serial: t.serial,
  kind: t.kind,
  status: t.status,
  amount: t.amount.toString(),
  networkCost: t.networkCost.toString(),
  charged: t.charged === null ? null : t.charged.toString(),
  total: t.total.toString(),
  display: { amount: formatUsd(t.amount), networkCost: formatUsd(t.networkCost), total: formatUsd(t.total) },
  recipient: t.recipient,
  note: t.note,
  createdAt: t.createdAt.toISOString(),
  completedAt: t.completedAt ? t.completedAt.toISOString() : null,
});

/** The owner comes from the session; the recipient is a username. A body with any other field (a user id) is a 400. */
export function sendRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const session = requireSession(deps);

  app.post("/sends/quotes", session, limitByUser(deps, RATE.send), async (c) => {
    const body = await parseJson(c, SendQuoteBody);
    const q = unwrap(
      await quoteSend(deps, c.get("userId"), {
        username: body.username,
        amount: usd(BigInt(body.amount)),
        ...(body.note !== undefined ? { note: body.note } : {}),
        ...(body.linkId !== undefined ? { linkId: body.linkId } : {}),
      }),
    );
    return c.json({
      quoteId: q.quoteId,
      amount: q.amount.toString(),
      networkCost: q.networkCost.toString(),
      total: q.total.toString(),
      display: { amount: formatUsd(q.amount), networkCost: formatUsd(q.networkCost), total: formatUsd(q.total) },
      recipient: q.recipient,
      expiresAt: q.expiresAt.toISOString(),
    });
  });

  app.post("/sends", session, limitByUser(deps, RATE.send), async (c) => {
    const body = await parseJson(c, TransferConfirmBody);
    const t = unwrap(await confirmTransfer(deps, c.get("userId"), { quoteId: body.quoteId, code: body.code, kind: "send" }));
    return c.json({ transferId: t.transferId, serial: t.serial, status: transferStatus(t.state) }, 201);
  });

  app.get("/sends/:idOrSerial", session, async (c) => c.json(transferJson(unwrap(await getTransfer(deps, c.get("userId"), c.req.param("idOrSerial"), "send")))));

  return app;
}
