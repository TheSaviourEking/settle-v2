import { cancelScheduled, isKillSwitch, setConfig, type SetConfigResult } from "@settle/application";
import { can, isConfigKind, type AdminPermission, type ConfigKind, type Outcome } from "@settle/contracts";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { ApiError, parseJson, unwrap } from "../../middleware/errors.js";
import { requireAdmin, requirePerm, requireSudo } from "../middleware/adminSession.js";
import { auditOf, reasonOf } from "../middleware/audit.js";
import type { AdminAppEnv, AdminDeps } from "../types.js";

const Change = z.object({
  value: z.unknown().refine((v) => v !== undefined, { message: "Required" }),
  baseVersion: z.number().int().positive(),
  effectiveFrom: z.union([z.literal("now"), z.string().datetime({ offset: true })]),
  reason: z.unknown(),
  confirm: z.unknown().optional(),
});
const Reason = z.object({ reason: z.unknown() });
const Kill = z.object({ on: z.boolean(), reason: z.unknown() });

/** A kill switch is retried this many times when another change lands between its read and its write. */
const KILL_ATTEMPTS = 3;

const permFor = (kind: ConfigKind): AdminPermission => (kind === "feature_flags" ? "config.flags" : "config.fees");

/** These routes also carry the kind in the path, read once by `kindGate`. */
type ConfigEnv = { Variables: AdminAppEnv["Variables"] & { configKind?: ConfigKind } };

/** The kind `kindGate` read. Only routes behind `kindGate` call this. */
function kindOf(c: Context<ConfigEnv>): ConfigKind {
  const kind = c.get("configKind");
  if (!kind) throw new Error("configKind read before kindGate");
  return kind;
}

/**
 * The kind in the path, and the role holding the permission it needs (D16), checked before sudo so a role without it
 * is told so first. Sets `configKind` for the handler.
 */
const kindGate: MiddlewareHandler<ConfigEnv> = async (c, next) => {
  const kind = c.req.param("kind") ?? "";
  if (!isConfigKind(kind)) throw new ApiError("VALIDATION", "Unknown setting.");
  const p = permFor(kind);
  if (!can(c.get("admin").role, p)) throw new ApiError("ADMIN_FORBIDDEN", "Your role can't do that.", undefined, { permission: p });
  c.set("configKind", kind);
  await next();
};

/** Sends a scheduled time as ISO. */
const scheduledJson = (s: { version: number; effectiveFrom: Date } | null) => (s ? { version: s.version, effectiveFrom: s.effectiveFrom.toISOString() } : null);
const resultJson = (r: SetConfigResult) => ({ version: r.version, before: r.before, cancelledScheduled: scheduledJson(r.cancelledScheduled) });

/**
 * Fees, limits and flags (D19, D20), each change a new config version through `setConfig`, which writes its own audit
 * row. A change needs its kind's permission, sudo and a typed CONFIRM, and each key's own permission is checked against
 * the admin's role. The kill switches need `config.kill` and sudo but no CONFIRM, and take effect now.
 */
export function configRoutes(deps: AdminDeps): Hono<AdminAppEnv> {
  const app = new Hono<ConfigEnv>();
  const signedIn = requireAdmin(deps);
  const sudo = requireSudo(deps);
  const d = { uow: deps.uow, clock: deps.clock };
  const consoleOf = (c: Context<ConfigEnv>) => {
    const { actor, ...audit } = auditOf(c);
    const role = c.get("admin").role;
    return { actor, audit, can: (p: AdminPermission) => can(role, p) };
  };

  app.post("/config/:kind", signedIn, kindGate, sudo, async (c) => {
    const kind = kindOf(c);
    const body = await parseJson(c, Change);
    if (body.confirm !== "CONFIRM") throw new ApiError("CONFIG_CONFIRM_REQUIRED", "Type CONFIRM to make this change.");
    const reason = reasonOf(body);
    const effectiveFrom = body.effectiveFrom === "now" ? deps.clock.now() : new Date(body.effectiveFrom);
    const done = unwrap(await setConfig(d, { kind, value: body.value, effectiveFrom, reason, baseVersion: body.baseVersion, ...consoleOf(c) }));
    return c.json(resultJson(done));
  });

  app.post("/config/:kind/cancel-scheduled", signedIn, kindGate, sudo, async (c) => {
    const kind = kindOf(c);
    const reason = reasonOf(await parseJson(c, Reason));
    const done = unwrap(await cancelScheduled(d, { kind, reason, ...consoleOf(c) }));
    return c.json({ version: done.version, cancelled: scheduledJson(done.cancelled) });
  });

  app.post("/flags/:key/kill", signedIn, requirePerm("config.kill"), sudo, async (c) => {
    const key = c.req.param("key");
    if (!isKillSwitch(key)) throw new ApiError("VALIDATION", "Only payoutsPaused and sendsPaused are kill switches.");
    const body = await parseJson(c, Kill);
    const reason = reasonOf(body);
    const attempt = async (): Promise<Outcome<SetConfigResult>> => {
      const now = deps.clock.now();
      const flags = await deps.uow.run((r) => r.config.effective("feature_flags", now));
      return setConfig(d, { kind: "feature_flags", value: { ...flags.value, [key]: body.on }, effectiveFrom: now, reason, baseVersion: flags.version, kill: true, ...consoleOf(c) });
    };
    // Another change landing between the read and the write is CONFLICT: read again and set only this key on top of it.
    let done = await attempt();
    for (let n = 1; n < KILL_ATTEMPTS && done.kind === "rejected" && done.code === "CONFLICT"; n++) done = await attempt();
    const r = unwrap(done);
    return c.json({ version: r.version, cancelledScheduled: scheduledJson(r.cancelledScheduled) });
  });

  return app;
}
