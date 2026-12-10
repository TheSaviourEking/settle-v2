import {
  addWithdrawAddress,
  checkWithdrawAddress,
  confirmTransfer,
  getTransfer,
  quoteWithdraw,
  removeWithdrawAddress,
  transferStatus,
  withdrawAddressesFor,
} from "@settle/application";
import { AddAddressBody, CheckAddressBody, formatUsd, TransferConfirmBody, usd, WithdrawQuoteBody } from "@settle/contracts";
import type { WithdrawAddressView } from "@settle/application";
import { Hono } from "hono";
import { parseJson, unwrap } from "../middleware/errors.js";
import { limitByUser, RATE } from "../middleware/rateLimit.js";
import { requireSession } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";
import { transferJson } from "./sends.js";

/** The one place a full address is shown: to the session owner, in Settings. Every other view shortens it. */
const addressJson = (a: WithdrawAddressView) => ({
  id: a.id,
  label: a.label,
  address: a.address,
  usableFrom: a.usableFrom.toISOString(),
  coolingOff: a.coolingOff,
});

/**
 * Saved wallet addresses and withdrawals to them. The owner is the session; an address is named by its saved id.
 * Adding one is two steps (check, then a step-up code bound to the pending id). Whether withdrawals are on, and
 * Tier 2, are the application's refusals (`WITHDRAWALS_OFF`, `TIER_REQUIRED`).
 */
export function withdrawalRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const session = requireSession(deps);

  app.get("/withdraw-addresses", session, async (c) => {
    const addresses = unwrap(await withdrawAddressesFor(deps, c.get("userId")));
    return c.json({ addresses: addresses.map(addressJson) });
  });

  app.post("/withdraw-addresses/check", session, limitByUser(deps, RATE.send), async (c) => {
    const body = await parseJson(c, CheckAddressBody);
    const r = unwrap(await checkWithdrawAddress(deps, c.get("userId"), { address: body.address, ...(body.label !== undefined ? { label: body.label } : {}) }));
    return c.json({ pendingId: r.pendingId, expiresAt: r.expiresAt.toISOString() });
  });

  app.post("/withdraw-addresses", session, limitByUser(deps, RATE.send), async (c) => {
    const body = await parseJson(c, AddAddressBody);
    const a = unwrap(await addWithdrawAddress(deps, c.get("userId"), { pendingId: body.pendingId, code: body.code }));
    return c.json(addressJson(a), 201);
  });

  app.delete("/withdraw-addresses/:id", session, async (c) => {
    unwrap(await removeWithdrawAddress(deps, c.get("userId"), c.req.param("id")));
    return c.json({ removed: true as const });
  });

  app.post("/withdrawals/quotes", session, limitByUser(deps, RATE.send), async (c) => {
    const body = await parseJson(c, WithdrawQuoteBody);
    const q = unwrap(await quoteWithdraw(deps, c.get("userId"), { addressId: body.addressId, amount: usd(BigInt(body.amount)) }));
    return c.json({
      quoteId: q.quoteId,
      amount: q.amount.toString(),
      networkCost: q.networkCost.toString(),
      total: q.total.toString(),
      display: { amount: formatUsd(q.amount), networkCost: formatUsd(q.networkCost), total: formatUsd(q.total) },
      address: q.address,
      expiresAt: q.expiresAt.toISOString(),
    });
  });

  app.post("/withdrawals", session, limitByUser(deps, RATE.send), async (c) => {
    const body = await parseJson(c, TransferConfirmBody);
    const t = unwrap(await confirmTransfer(deps, c.get("userId"), { quoteId: body.quoteId, code: body.code, kind: "withdraw" }));
    return c.json({ transferId: t.transferId, serial: t.serial, status: transferStatus(t.state) }, 201);
  });

  app.get("/withdrawals/:idOrSerial", session, async (c) => c.json(transferJson(unwrap(await getTransfer(deps, c.get("userId"), c.req.param("idOrSerial"), "withdraw")))));

  return app;
}
