import { closeComplianceCase, decideComplianceCase, releaseHeldRecovery, type UserActionDeps } from "@settle/application";
import { Hono } from "hono";
import { z } from "zod";
import { parseJson, unwrap } from "../../middleware/errors.js";
import { logOf } from "../../log.js";
import { requireWrite } from "../middleware/adminSession.js";
import { reasonOf } from "../middleware/audit.js";
import type { AdminAppEnv, AdminDeps } from "../types.js";

const Reason = z.object({ reason: z.unknown() });
const Decide = Reason.extend({ checkId: z.string().uuid(), decision: z.enum(["approve", "reject"]) });

/**
 * Compliance cases (`cases.decide`, sudo, reason): close a case (never a `not_me` case: unfreezing closes it), decide
 * the check a case is about (the CLI's `settleCheck`), and release a recovery held after "It wasn't me". Each use case
 * writes its own audit row.
 */
export function caseRoutes(deps: AdminDeps): Hono<AdminAppEnv> {
  const app = new Hono<AdminAppEnv>();
  const d: UserActionDeps = { uow: deps.uow, clock: deps.clock, log: logOf(deps) };
  const decide = requireWrite(deps, "cases.decide");

  app.post("/cases/:id/close", decide, async (c) => {
    const reason = reasonOf(await parseJson(c, Reason));
    return c.json(unwrap(await closeComplianceCase(d, c.get("admin"), { caseId: c.req.param("id"), reason })));
  });

  app.post("/cases/:id/decide", decide, async (c) => {
    const body = await parseJson(c, Decide);
    const reason = reasonOf(body);
    return c.json(unwrap(await decideComplianceCase(d, c.get("admin"), { caseId: c.req.param("id"), checkId: body.checkId, decision: body.decision, reason })));
  });

  app.post("/recoveries/:attemptId/release", decide, async (c) => {
    const reason = reasonOf(await parseJson(c, Reason));
    return c.json(unwrap(await releaseHeldRecovery(d, c.get("admin"), { attemptId: c.req.param("attemptId"), reason })));
  });

  return app;
}
