import { statementFor, type Statement } from "@settle/application";
import { wholeCents } from "@settle/domain";
import { Hono } from "hono";
import { ApiError } from "../middleware/errors.js";
import { requireSession } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

/** Micro-USD as strings, as the API sends money. */
const wire = (s: Statement) => ({
  opening: s.opening.toString(),
  paidIn: { count: s.paidIn.count, total: s.paidIn.total.toString() },
  receivedFromPeople: s.receivedFromPeople.toString(),
  cashedOut: s.cashedOut.toString(),
  cashOutReturned: s.cashOutReturned.toString(),
  cashOutReturnedLater: s.cashOutReturnedLater.toString(),
  returnedLaterMonth: s.returnedLaterMonth,
  sent: s.sent.toString(),
  withdrawn: s.withdrawn.toString(),
  networkFees: s.networkFees.toString(),
  broughtOver: s.broughtOver.toString(),
  adjustments: s.adjustments === null ? null : s.adjustments.toString(),
  closing: s.closing.toString(),
});

/** The monthly statement. The user id comes from the session and nowhere else. */
export function statementRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  /**
   * The ledger's figures, and `shown`: the same in whole cents that add up (`wholeCents`), which is what the page draws.
   * A month that is not one, has not ended or is older than the account is 404.
   */
  app.get("/statements/:month", requireSession(deps), async (c) => {
    const month = c.req.param("month");
    const userId = c.get("userId");
    const s = await deps.uow.run((r) => statementFor(r, userId, month, deps.clock.now()));
    if (!s) throw new ApiError("NOT_FOUND", "There is no statement for that month");
    return c.json({ month, ...wire(s), shown: wire(wholeCents(s)) });
  });

  return app;
}
