import {
  CONFIG_EDITABLE,
  CONFIG_SHAPES,
  ConfigMissingError,
  featureFlagsShape,
  formatUsd,
  limitsConflictWithRisk,
  ok,
  parseUsd,
  rejected,
  type AdminPermission,
  type ConfigEditable,
  type ConfigKind,
  type ConfigValue,
  type LimitTiers,
  type Outcome,
  type RiskSettings,
  type Versioned,
} from "@settle/contracts";
import type { AuditRow, Clock, Repos, UnitOfWork } from "@settle/ports";
import { checkReason } from "../admin/auth.js";
import { refuse } from "../payouts/refusal.js";

export type SetConfigDeps = { uow: UnitOfWork; clock: Clock };

/** Who an audit row names beyond `actor`: the console passes the admin, the request and how they signed in. */
export type ConfigAudit = Pick<AuditRow, "adminId" | "requestId" | "auth" | "category">;

export type SetConfigInput = {
  kind: ConfigKind;
  value: unknown;
  effectiveFrom: Date;
  actor: string;
  reason: string;
  /** The version the change was made from. The console always sends it; the CLI may omit it. */
  baseVersion?: number;
  /** The console: each changed key's own permission, and the console's narrower bounds. The CLI passes none. */
  can?: (p: AdminPermission) => boolean;
  /** A kill switch (D20): effective now, exempt from the pending-schedule rule, and it supersedes the pending version. */
  kill?: boolean;
  audit?: ConfigAudit;
};

export type SetConfigResult = { version: number; before: number | null; cancelledScheduled: { version: number; effectiveFrom: Date } | null };

/** The flags a kill switch may set (D20). */
export const KILL_SWITCHES = ["payoutsPaused", "sendsPaused"] as const;
export type KillSwitch = (typeof KILL_SWITCHES)[number];
export const isKillSwitch = (k: string): k is KillSwitch => (KILL_SWITCHES as readonly string[]).includes(k);

/** A change may take effect from a minute ago (clock skew in the console) up to 90 days ahead (D19). */
const PAST_SLACK_MS = 60_000;
const AHEAD_MAX_MS = 90 * 86_400_000;
const WAT_OFFSET_MS = 3_600_000; // Africa/Lagos is UTC+1 year-round.
const FLAG_KEYS = Object.keys(featureFlagsShape.shape);

/** "2026-12-11 11:00 WAT". */
export function watTime(at: Date): string {
  return `${new Date(at.getTime() + WAT_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ")} WAT`;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Every leaf path whose value differs between `a` and `b`. */
function changedPaths(a: unknown, b: unknown, path: string[] = []): string[][] {
  if (isRecord(a) && isRecord(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    return keys.flatMap((k) => changedPaths(a[k], b[k], [...path, k]));
  }
  return JSON.stringify(a) === JSON.stringify(b) ? [] : [path];
}

const at = (v: unknown, path: string[]): unknown => path.reduce<unknown>((o, k) => (isRecord(o) ? o[k] : undefined), v);
const samePath = (a: string[], b: string[]): boolean => a.length === b.length && a.every((k, i) => k === b[i]);
const editableOf = (kind: ConfigKind, path: string[]): ConfigEditable | undefined => CONFIG_EDITABLE.find((e) => e.kind === kind && samePath(e.path, path));
const editableIndex = (kind: ConfigKind, path: string[]): number => {
  const i = CONFIG_EDITABLE.findIndex((e) => e.kind === kind && samePath(e.path, path));
  return i < 0 ? CONFIG_EDITABLE.length : i;
};

/** A value as the console shows it: bps as a percentage, USD as dollars, seconds, booleans as On/Off. */
function render(kind: ConfigKind, path: string[], v: unknown): string {
  if (v === undefined) return "none";
  if (typeof v === "boolean") return v ? "On" : "Off";
  const unit = editableOf(kind, path)?.unit;
  if (unit === "bps" && typeof v === "number") return `${(v / 100).toFixed(2)}%`;
  if (unit === "seconds" && typeof v === "number") return `${v} s`;
  if (unit === "usd" && typeof v === "string") {
    const micro = parseUsd(v);
    // Whole cents read as the app shows money; a finer amount is shown exactly rather than truncated.
    return micro % 10_000n === 0n ? formatUsd(micro) : `$${v}`;
  }
  return typeof v === "string" ? v : JSON.stringify(v);
}

const labelOf = (kind: ConfigKind, path: string[]): string => editableOf(kind, path)?.label ?? path.join(".");
const toMicro = (dollars: number): bigint => BigInt(Math.round(dollars * 1_000_000));

/** Inside the bounds the console allows for `e` (narrower than the shape's where they differ). */
function withinBounds(e: ConfigEditable, v: unknown): boolean {
  if (e.unit === "usd") {
    if (typeof v !== "string") return false;
    const micro = parseUsd(v);
    return micro >= toMicro(e.min) && micro <= toMicro(e.max);
  }
  return typeof v === "number" && v >= e.min && v <= e.max;
}

/**
 * The console's rules for each changed key: it must be one the console may change, the admin's role must hold its
 * permission, and its value must be inside the console's bounds. Null when every key passes.
 */
function consoleRefusal(kind: ConfigKind, paths: string[][], value: unknown, can: (p: AdminPermission) => boolean, kill: boolean): Outcome<never> | null {
  for (const path of paths) {
    if (kind === "feature_flags") {
      const key = path[0] ?? "";
      if (path.length !== 1 || !FLAG_KEYS.includes(key)) return rejected("ADMIN_FORBIDDEN", "That setting is changed on the server, not in the console.");
      // The kill switches change only through the kill path (D20): `config.kill`, effective now, no schedule.
      if (!kill && isKillSwitch(key)) return rejected("VALIDATION", "Use the kill switch to pause or resume. It takes effect now.");
      const perm: AdminPermission = kill ? "config.kill" : "config.flags";
      if (!can(perm)) return refuse("ADMIN_FORBIDDEN", "Your role can't change that.", { permission: perm });
      continue;
    }
    const e = editableOf(kind, path);
    if (!e) return refuse("ADMIN_FORBIDDEN", "That setting is changed on the server, not in the console.", { issues: path.join(".") });
    if (!can(e.perm)) return refuse("ADMIN_FORBIDDEN", e.perm === "team.manage" ? "Only an Owner changes approval thresholds." : "Your role can't change that.", { permission: e.perm });
  }
  const out = paths.map((p) => editableOf(kind, p)).filter((e): e is ConfigEditable => e !== undefined && !withinBounds(e, at(value, e.path)));
  if (out.length > 0) {
    return refuse("CONFIG_INVALID", out.map((e) => `${e.label} must be from ${e.min} to ${e.max}.`).join(" "), { issues: out.map((e) => e.path.join(".")).join(", ") });
  }
  return null;
}

const CROSS_KINDS: readonly ConfigKind[] = ["limit_tiers", "risk_settings"];

/**
 * Serialises writers of `kind` until the transaction ends. `limit_tiers` and `risk_settings` share one rule, so a write
 * to either takes both locks, always in the same order (no deadlock): a write to the other kind cannot slip in between
 * the cross-kind check and the insert.
 */
async function lockFor(r: Repos, kind: ConfigKind): Promise<void> {
  for (const k of CROSS_KINDS.includes(kind) ? CROSS_KINDS : [kind]) await r.config.lockKind(k);
}

/**
 * The would-be effective set must still satisfy the rule that spans kinds (resolveConfig fails closed on it): `value`
 * is checked against the other kind in effect at `effectiveFrom` and against the other kind's pending scheduled version,
 * which will take effect later whatever this change does.
 */
async function crossKindProblem(r: Repos, kind: ConfigKind, value: unknown, effectiveFrom: Date, now: Date): Promise<string | null> {
  if (!CROSS_KINDS.includes(kind)) return null;
  const otherKind = kind === "risk_settings" ? "limit_tiers" : "risk_settings";
  const others: Array<Versioned<unknown> & { scheduled?: Date }> = [];
  const inEffect = await r.config.effective(otherKind, effectiveFrom).catch(missingIsNull);
  if (inEffect) others.push(inEffect);
  const pending = await r.config.pendingScheduled(otherKind, now);
  if (pending && pending.version !== inEffect?.version) others.push({ ...(await r.config.atVersion(otherKind, pending.version)), scheduled: pending.effectiveFrom });
  for (const other of others) {
    const problem =
      kind === "risk_settings" ? limitsConflictWithRisk(other.value as LimitTiers, value as RiskSettings) : limitsConflictWithRisk(value as LimitTiers, other.value as RiskSettings);
    if (!problem) continue;
    const otherName = `${otherKind} v${other.version}${other.scheduled ? ` scheduled for ${watTime(other.scheduled)}` : ""}`;
    return `${problem} (${kind} new / ${otherName})`;
  }
  return null;
}

function missingIsNull(e: unknown): null {
  if (e instanceof ConfigMissingError) return null;
  throw e;
}

const categoryOf = (kind: ConfigKind): NonNullable<AuditRow["category"]> => (kind === "feature_flags" ? "FLG" : "FEE");

function auditRow(i: { kind: ConfigKind; actor: string; audit?: ConfigAudit; now: Date; action: string; subjectId: string; note: string; target: string; before: string; after: string }): AuditRow {
  const a = i.audit ?? {};
  return {
    at: i.now,
    actor: i.actor,
    action: i.action,
    subjectId: i.subjectId,
    note: i.note,
    category: a.category ?? categoryOf(i.kind),
    target: i.target,
    before: i.before,
    after: i.after,
    ...(a.adminId === undefined ? {} : { adminId: a.adminId }),
    ...(a.requestId === undefined ? {} : { requestId: a.requestId }),
    ...(a.auth === undefined ? {} : { auth: a.auth }),
  };
}

/**
 * Writes the next version of a config kind (D19, D20), for the console and `pnpm config:set` alike, in one transaction:
 * the shape; the base version (`CONFLICT` if the effective one has moved); with `can` (the console) each changed key's
 * permission, the console's bounds and `CONFIG_UNCHANGED`; the rule that spans kinds; `CONFIG_SCHEDULE_PENDING`
 * unless `kill`; a time from a minute ago to 90 days ahead; then the version and one `config:{kind}` audit row whose
 * `before` and `after` are the changed keys as the console shows them. A kill writes effective now and supersedes a
 * pending version, which it returns and records in the audit row.
 */
export async function setConfig(deps: SetConfigDeps, i: SetConfigInput): Promise<Outcome<SetConfigResult>> {
  const now = deps.clock.now();
  const reason = checkReason(i.reason);
  if (!("note" in reason)) return reason;
  const parsed = CONFIG_SHAPES[i.kind].safeParse(i.value);
  if (!parsed.success) {
    const issues = [...new Set(parsed.error.issues.map((x) => x.path.join(".") || "(value)"))];
    const why = parsed.error.issues.map((x) => `${x.path.join(".") || "(value)"}: ${x.message}`).join("; ");
    return refuse("CONFIG_INVALID", `That is not a valid ${i.kind}: ${why}`, { issues: issues.join(", ") });
  }
  const value = parsed.data;
  const kill = i.kill === true;
  if (kill && i.kind !== "feature_flags") return rejected("VALIDATION", "Only a feature flag is a kill switch.");
  const effectiveFrom = kill ? now : i.effectiveFrom;
  if (Number.isNaN(effectiveFrom.getTime()) || effectiveFrom.getTime() < now.getTime() - PAST_SLACK_MS || effectiveFrom.getTime() > now.getTime() + AHEAD_MAX_MS) {
    return refuse("CONFIG_INVALID", "Pick a time from now up to 90 days ahead.", { issues: "effectiveFrom" });
  }

  return deps.uow.run(async (r): Promise<Outcome<SetConfigResult>> => {
    await lockFor(r, i.kind);
    const current: Versioned<ConfigValue<ConfigKind>> | null = await r.config.effective(i.kind, now).catch(missingIsNull);
    if (i.baseVersion !== undefined && current?.version !== i.baseVersion) {
      return refuse("CONFLICT", "Someone changed this setting since you opened it. Reload to see the current value.", current ? { version: String(current.version) } : undefined);
    }
    const paths = changedPaths(current?.value ?? {}, value).sort((a, b) => editableIndex(i.kind, a) - editableIndex(i.kind, b));
    if (kill && paths.some((p) => p.length !== 1 || !isKillSwitch(p[0] ?? ""))) return rejected("VALIDATION", "A kill switch changes only its own flag.");
    if (i.can) {
      const refused = consoleRefusal(i.kind, paths, value, i.can, kill);
      if (refused) return refused;
    }
    const problem = await crossKindProblem(r, i.kind, value, effectiveFrom, now);
    if (problem) return refuse("CONFIG_INVALID", `That would break the config rules: ${problem}.`, { issues: problem.split(" ")[0] ?? "" });
    const pending = await r.config.pendingScheduled(i.kind, now);
    // A kill switch already in the requested state, with nothing scheduled: it is in effect, so say so and write nothing.
    if (kill && current && paths.length === 0 && !pending) return ok({ version: current.version, before: current.version, cancelledScheduled: null });
    // The console only. The CLI may re-apply the value in effect (the deploy runbook applies the example files, which
    // can equal what a migration seeded). An unchanged kill still goes ahead when something is scheduled: it pins the
    // value now against the scheduled one.
    if (i.can && paths.length === 0 && !(kill && pending)) return rejected("CONFIG_UNCHANGED", "That is the value in effect now. Nothing was changed.");
    if (pending && !kill) {
      return refuse("CONFIG_SCHEDULE_PENDING", `A change is already scheduled for ${watTime(pending.effectiveFrom)}. Cancel it first.`, {
        version: String(pending.version),
        effectiveFrom: pending.effectiveFrom.toISOString(),
      });
    }

    const { version } = await r.config.insert(i.kind, value as never, { effectiveFrom, actor: i.actor, reason: reason.note, now });
    const cancelled = kill && pending ? pending : null;
    const after = paths.map((p) => render(i.kind, p, at(value, p))).join("; ");
    await r.compliance.audit(
      auditRow({
        ...i,
        now,
        action: `config:${i.kind}`,
        subjectId: `${i.kind}:v${version}`,
        note: reason.note,
        target: paths.length === 0 ? "no change" : paths.map((p) => labelOf(i.kind, p)).join("; "),
        before: paths.map((p) => render(i.kind, p, at(current?.value, p))).join("; "),
        after: cancelled ? [after, `cancelled scheduled v${cancelled.version} for ${watTime(cancelled.effectiveFrom)}`].filter((s) => s !== "").join("; ") : after,
      }),
    );
    return ok({ version, before: current?.version ?? null, cancelledScheduled: cancelled });
  });
}

/**
 * Cancels the pending scheduled version of `kind` (D19): writes a new version holding the value in effect now, effective
 * now, so it is the highest version and the scheduled one never takes effect. With `can` (the console), the admin must
 * hold the permission of every key the scheduled version would have changed. Audits `config:{kind}:cancel-scheduled`.
 * `CONFIG_UNCHANGED` when nothing is scheduled; `CONFLICT` when nothing is in effect yet to keep.
 */
export async function cancelScheduled(
  deps: SetConfigDeps,
  i: { kind: ConfigKind; actor: string; reason: string; can?: (p: AdminPermission) => boolean; audit?: ConfigAudit },
): Promise<Outcome<{ version: number; cancelled: { version: number; effectiveFrom: Date } }>> {
  const now = deps.clock.now();
  const reason = checkReason(i.reason);
  if (!("note" in reason)) return reason;
  return deps.uow.run(async (r): Promise<Outcome<{ version: number; cancelled: { version: number; effectiveFrom: Date } }>> => {
    await lockFor(r, i.kind);
    const pending = await r.config.pendingScheduled(i.kind, now);
    if (!pending) return rejected("CONFIG_UNCHANGED", "Nothing is scheduled. Nothing was changed.");
    const current = await r.config.effective(i.kind, now).catch(missingIsNull);
    if (!current) return rejected("CONFLICT", "Nothing is in effect yet to keep, so the scheduled change can't be cancelled. Change it instead.");
    const scheduled = await r.config.atVersion(i.kind, pending.version);
    const paths = changedPaths(current.value, scheduled.value).sort((a, b) => editableIndex(i.kind, a) - editableIndex(i.kind, b));
    if (i.can) {
      // Cancelling needs the same permissions as making the change; the bounds do not apply (nothing new is set). A key
      // outside CONFIG_EDITABLE (set from the CLI) needs `team.manage`: only an Owner undoes what the console can't make.
      const perms = paths.map((p): AdminPermission => (i.kind === "feature_flags" ? "config.flags" : (editableOf(i.kind, p)?.perm ?? "team.manage")));
      const missing = perms.find((p) => !i.can?.(p));
      if (missing) return refuse("ADMIN_FORBIDDEN", "Your role can't change that.", { permission: missing });
    }
    // Keeping today's value must still fit the other kind, including its own scheduled version.
    const problem = await crossKindProblem(r, i.kind, current.value, now, now);
    if (problem) return refuse("CONFIG_INVALID", `Keeping the current value would break the config rules: ${problem}.`, { issues: problem.split(" ")[0] ?? "" });
    const { version } = await r.config.insert(i.kind, current.value as never, { effectiveFrom: now, actor: i.actor, reason: reason.note, now });
    await r.compliance.audit(
      auditRow({
        ...i,
        now,
        action: `config:${i.kind}:cancel-scheduled`,
        subjectId: `${i.kind}:v${version}`,
        note: reason.note,
        target: paths.map((p) => labelOf(i.kind, p)).join("; "),
        before: `scheduled v${pending.version} for ${watTime(pending.effectiveFrom)}: ${paths.map((p) => render(i.kind, p, at(scheduled.value, p))).join("; ")}`,
        after: `kept v${current.version}: ${paths.map((p) => render(i.kind, p, at(current.value, p))).join("; ")}`,
      }),
    );
    return ok({ version, cancelled: pending });
  });
}
