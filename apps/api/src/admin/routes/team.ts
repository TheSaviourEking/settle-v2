import { changeRole, disable, finishAddPasskey, invite, revokePasskey, startAddPasskey, type AdminAuthDeps, type TeamDeps } from "@settle/application";
import { ADMIN_ROLES } from "@settle/contracts";
import { Hono } from "hono";
import { z } from "zod";
import { parseJson, unwrap } from "../../middleware/errors.js";
import { logOf } from "../../log.js";
import { requireWrite } from "../middleware/adminSession.js";
import { reasonOf } from "../middleware/audit.js";
import type { AdminAppEnv, AdminDeps } from "../types.js";

const Reason = z.object({ reason: z.unknown() });
const Role = z.enum(ADMIN_ROLES);
const Invite = Reason.extend({ email: z.string().min(1).max(254), name: z.string().min(1).max(100), role: Role });
const ChangeRole = Reason.extend({ role: Role });
const Finish = z.object({ challengeId: z.string().uuid(), response: z.unknown(), name: z.string().max(60).optional() });

/**
 * The team (`team.manage`, sudo, reason) and the caller's own passkeys (`passkeys.own`; the use cases ask for sudo,
 * and revoking takes a reason). An invite whose email could not be sent answers `{ sent: false, link }`: the link is
 * shown to the inviter once, in this response only, and never logged.
 */
export function teamRoutes(deps: AdminDeps): Hono<AdminAppEnv> {
  const app = new Hono<AdminAppEnv>();
  const team: TeamDeps = { uow: deps.uow, clock: deps.clock, random: deps.random, notifier: deps.notifier, adminOrigin: deps.env.adminOrigin };
  const auth: AdminAuthDeps = {
    uow: deps.uow,
    clock: deps.clock,
    random: deps.random,
    passkeys: deps.passkeys,
    log: logOf(deps),
    rp: { id: deps.env.adminRpId, origin: deps.env.adminOrigin },
  };
  const manage = requireWrite(deps, "team.manage");
  const own = requireWrite(deps, "passkeys.own");

  app.post("/team/invites", manage, async (c) => {
    const body = await parseJson(c, Invite);
    const reason = reasonOf(body);
    const done = unwrap(await invite(team, c.get("admin"), { email: body.email, name: body.name, role: body.role, reason }));
    return c.json(done.sent ? { adminId: done.adminId, sent: true as const } : { adminId: done.adminId, sent: false as const, link: done.link });
  });

  app.patch("/team/:id", manage, async (c) => {
    const body = await parseJson(c, ChangeRole);
    const reason = reasonOf(body);
    return c.json(unwrap(await changeRole(team, c.get("admin"), { adminId: c.req.param("id"), role: body.role, reason })));
  });

  app.post("/team/:id/disable", manage, async (c) => {
    const reason = reasonOf(await parseJson(c, Reason));
    return c.json(unwrap(await disable(team, c.get("admin"), { adminId: c.req.param("id"), reason })));
  });

  app.post("/passkeys/options", own, async (c) => c.json(unwrap(await startAddPasskey(auth, c.get("admin")))));

  app.post("/passkeys/verify", own, async (c) => {
    const body = await parseJson(c, Finish);
    return c.json(unwrap(await finishAddPasskey(auth, c.get("admin"), { challengeId: body.challengeId, response: body.response, ...(body.name === undefined ? {} : { name: body.name }) })));
  });

  app.delete("/passkeys/:id", own, async (c) => {
    const reason = reasonOf(await parseJson(c, Reason));
    unwrap(await revokePasskey(auth, c.get("admin"), { passkeyId: c.req.param("id"), reason }));
    return c.json({ revoked: true as const });
  });

  return app;
}
