import {
  cancelAdjustment,
  decideAdjustment,
  escalateReconCase,
  proposeAdjustment,
  requestReconRun,
  resolveReconCase,
  type ProposedSpec,
  type UserActionDeps,
} from "@settle/application";
import { Money, usd } from "@settle/contracts";
import { Hono } from "hono";
import { z } from "zod";
import { ApiError, parseJson, unwrap } from "../../middleware/errors.js";
import { logOf } from "../../log.js";
import { requireWrite } from "../middleware/adminSession.js";
import { reasonOf } from "../middleware/audit.js";
import type { AdminAppEnv, AdminDeps } from "../types.js";

const Reason = z.object({ reason: z.unknown() });
/** Micro-USD as a decimal string, as every amount on the wire. */
const Amount = Money.transform((s) => usd(BigInt(s)));
const Username = z.string().min(1).max(64);
const HolderKey = z.string().min(1).max(200);
/**
 * What a maker proposes (D9). A user is named by username, as the console names them. `reverse` names an approved
 * adjustment (its serial) and is offered on that adjustment's page; `suspense_to_user` is offered from a
 * `wallet_surplus` case (with its serial in `reconCaseSerial`) once the money is attributed.
 */
const Spec = z.union([
  z.object({ template: z.enum(["credit_user", "debit_user"]), username: Username, holderKey: HolderKey, amount: Amount }),
  z.object({ template: z.enum(["holder_loss", "holder_surplus"]), holderKey: HolderKey, amount: Amount }),
  z.object({ template: z.literal("suspense_to_user"), username: Username, amount: Amount }),
  z.object({ template: z.literal("fee_wallet_sweep"), amount: Amount }),
  z.object({ template: z.literal("reverse"), of: z.string().min(1).max(64) }),
]);
const Propose = Reason.extend({ spec: Spec, reconCaseSerial: z.string().min(1).max(32).optional() });

/**
 * Reconciliation (D5 to D7) and adjustments (D9). "Run now" and resolving need `recon.resolve` and sudo; escalating
 * needs `recon.escalate` only. Proposing and cancelling need `adjustments.propose`, approving and rejecting
 * `adjustments.approve`, all with sudo. Every use case writes its own audit row.
 */
export function reconRoutes(deps: AdminDeps): Hono<AdminAppEnv> {
  const app = new Hono<AdminAppEnv>();
  const d: UserActionDeps = { uow: deps.uow, clock: deps.clock, log: logOf(deps) };
  const adj = { uow: deps.uow, clock: deps.clock };

  app.post("/recon/run", requireWrite(deps, "recon.resolve"), async (c) => {
    const reason = reasonOf(await parseJson(c, Reason));
    return c.json(unwrap(await requestReconRun(d, c.get("admin"), { reason })));
  });

  app.post("/recon/cases/:serial/resolve", requireWrite(deps, "recon.resolve"), async (c) => {
    const reason = reasonOf(await parseJson(c, Reason));
    return c.json(unwrap(await resolveReconCase(d, c.get("admin"), { serial: c.req.param("serial"), reason })));
  });

  app.post("/recon/cases/:serial/escalate", requireWrite(deps, "recon.escalate"), async (c) => {
    const reason = reasonOf(await parseJson(c, Reason));
    return c.json(unwrap(await escalateReconCase(d, c.get("admin"), { serial: c.req.param("serial"), reason })));
  });

  app.post("/adjustments", requireWrite(deps, "adjustments.propose"), async (c) => {
    const body = await parseJson(c, Propose);
    const reason = reasonOf(body);
    const spec = await specOf(deps, body.spec);
    const done = unwrap(await proposeAdjustment(adj, c.get("admin"), { spec, reason, ...(body.reconCaseSerial === undefined ? {} : { reconCaseSerial: body.reconCaseSerial.trim().toUpperCase() }) }));
    return c.json(done);
  });

  app.post("/adjustments/:serial/approve", requireWrite(deps, "adjustments.approve"), async (c) => {
    const note = reasonOf(await parseJson(c, Reason));
    return c.json(unwrap(await decideAdjustment(adj, c.get("admin"), { serial: c.req.param("serial").trim().toUpperCase(), decision: "approve", note })));
  });

  app.post("/adjustments/:serial/reject", requireWrite(deps, "adjustments.approve"), async (c) => {
    const note = reasonOf(await parseJson(c, Reason));
    return c.json(unwrap(await decideAdjustment(adj, c.get("admin"), { serial: c.req.param("serial").trim().toUpperCase(), decision: "reject", note })));
  });

  app.post("/adjustments/:serial/cancel", requireWrite(deps, "adjustments.propose"), async (c) => {
    const note = reasonOf(await parseJson(c, Reason));
    return c.json(unwrap(await cancelAdjustment(adj, c.get("admin"), { serial: c.req.param("serial").trim().toUpperCase(), note })));
  });

  return app;
}

/** The spec with each username replaced by the user's id; an unknown username is NOT_FOUND. */
async function specOf(deps: Pick<AdminDeps, "uow">, s: z.infer<typeof Spec>): Promise<ProposedSpec> {
  const idOf = async (username: string): Promise<string> => {
    const u = await deps.uow.run((r) => r.console.userByUsername(username));
    if (!u) throw new ApiError("NOT_FOUND", "No such user.");
    return u.id;
  };
  switch (s.template) {
    case "reverse":
      return { template: "reverse", of: s.of.trim().toUpperCase() };
    case "credit_user":
    case "debit_user":
      return { template: s.template, userId: await idOf(s.username), holderKey: s.holderKey, amount: s.amount };
    case "suspense_to_user":
      return { template: s.template, userId: await idOf(s.username), amount: s.amount };
    case "holder_loss":
    case "holder_surplus":
      return { template: s.template, holderKey: s.holderKey, amount: s.amount };
    case "fee_wallet_sweep":
      return { template: s.template, amount: s.amount };
  }
}
