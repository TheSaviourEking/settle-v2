import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { CONFIG_KINDS, CONFIG_SHAPES, isConfigKind, limitsConflictWithRisk, type ConfigKind, type LimitTiers, type RiskSettings } from "@settle/contracts";
import { createConfigRepo, createDb } from "@settle/persistence";

export type CliIo = {
  out(line: string): void;
  err(line: string): void;
  /** `DATABASE_URL` is the OWNER connection: config is written by an operator, never by the app role. */
  env: { DATABASE_URL?: string | undefined };
  now(): Date;
  /** Relative file arguments resolve against this (where the operator ran `pnpm`). */
  cwd: string;
};

/** Postgres SQLSTATE or the error class: never the message, which may carry the connection URL. */
function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/i.test(code)) return code;
  return e instanceof Error ? e.name : "unknown";
}

/** Positionals plus `--name value` options. Unknown options are an error: a typo never drops a safety flag. */
function parse(argv: string[], names: readonly string[]): { positional: string[]; values: Record<string, string> } | { error: string } {
  const positional: string[] = [];
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--") continue; // pnpm passes a separator through on some versions
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const name = a.slice(2);
    if (!names.includes(name)) return { error: `unknown option ${JSON.stringify(a)}` };
    const v = argv[++i];
    if (v === undefined || v.startsWith("--")) return { error: `--${name} needs a value` };
    values[name] = v;
  }
  return { positional, values };
}

class CrossKindConflict extends Error {}

const json = (v: unknown): string => JSON.stringify(v);

const SET_USAGE = "usage: pnpm config:set <kind> <file.json> --actor <name> --reason <text> [--effective-from <ISO time>]";

function fail(io: CliIo, message: string, usage?: string): number {
  io.err(`error: ${message}`);
  if (usage) io.err(usage);
  return 1;
}

/** `pnpm config:set`: validates a JSON file against its kind's shape and appends it as the next version. */
export async function runSet(argv: string[], io: CliIo): Promise<number> {
  const args = parse(argv, ["actor", "reason", "effective-from"]);
  if ("error" in args) return fail(io, args.error, SET_USAGE);
  const [kind, file, ...extra] = args.positional;
  if (kind === undefined || file === undefined || extra.length > 0) return fail(io, "expected a kind and a file", SET_USAGE);
  if (!isConfigKind(kind)) return fail(io, `unknown kind ${JSON.stringify(kind)}; one of ${CONFIG_KINDS.join(", ")}`);
  const actor = args.values.actor?.trim();
  const reason = args.values.reason?.trim();
  if (!actor) return fail(io, "--actor is required: who is making this change", SET_USAGE);
  if (!reason) return fail(io, "--reason is required: why", SET_USAGE);

  const now = io.now();
  let effectiveFrom = now;
  if (args.values["effective-from"] !== undefined) {
    effectiveFrom = new Date(args.values["effective-from"]);
    if (Number.isNaN(effectiveFrom.getTime())) return fail(io, "--effective-from must be an ISO time such as 2026-12-01T00:00:00Z");
  }

  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(isAbsolute(file) ? file : resolve(io.cwd, file), "utf8"));
  } catch (e) {
    return fail(io, e instanceof SyntaxError ? `${file} is not valid JSON` : `cannot read ${file} (${errorCode(e)})`);
  }
  const parsed = CONFIG_SHAPES[kind].safeParse(raw);
  if (!parsed.success) {
    const why = parsed.error.issues.map((i) => `${i.path.join(".") || "(value)"}: ${i.message}`).join("; ");
    return fail(io, `${file} is not a valid ${kind}: ${why}`);
  }

  const url = io.env.DATABASE_URL;
  if (!url) return fail(io, "DATABASE_URL (the owner connection) is not set");
  const db = createDb(url, { max: 1 });
  try {
    const result = await db.transaction(async (tx) => {
      const repo = createConfigRepo(tx);
      const before = await repo.effective(kind, now).catch(() => null);
      // The would-be effective set must still satisfy the rule that spans kinds (resolveConfig fails closed
      // on it, which would stop every quote): check the new value against the other kind in effect then.
      if (kind === "risk_settings" || kind === "limit_tiers") {
        const other = await repo.effective(kind === "risk_settings" ? "limit_tiers" : "risk_settings", effectiveFrom).catch(() => null);
        if (other) {
          const problem =
            kind === "risk_settings"
              ? limitsConflictWithRisk(other.value as LimitTiers, parsed.data as RiskSettings)
              : limitsConflictWithRisk(parsed.data as LimitTiers, other.value as RiskSettings);
          if (problem) throw new CrossKindConflict(`${problem} (limit_tiers v${kind === "limit_tiers" ? "new" : other.version} / risk_settings v${kind === "risk_settings" ? "new" : other.version})`);
        }
      }
      const { version } = await repo.insert(kind, parsed.data as never, { effectiveFrom, actor, reason, now });
      return { before, version };
    });
    const old = result.before ? `v${result.before.version} ${json(result.before.value)}` : "none";
    io.out(`${kind} ${old} → v${result.version} ${json(parsed.data)}`);
    io.out(`effective from ${effectiveFrom.toISOString()}, by ${actor}: ${reason}`);
    return 0;
  } catch (e) {
    if (e instanceof CrossKindConflict) return fail(io, `${file} would break the config rules: ${e.message}; nothing written`);
    return fail(io, `could not write config (${errorCode(e)})`);
  } finally {
    await db.$client.end().catch(() => undefined);
  }
}

/** `pnpm config:show`: the version of each kind in effect now, with who set it and why. */
export async function runShow(argv: string[], io: CliIo): Promise<number> {
  const args = parse(argv, []);
  if ("error" in args || args.positional.length > 0) return fail(io, "config:show takes no arguments");
  const url = io.env.DATABASE_URL;
  if (!url) return fail(io, "DATABASE_URL (the owner connection) is not set");
  const db = createDb(url, { max: 1 });
  try {
    const now = io.now();
    const rows = await db.$client<{ kind: ConfigKind; version: number; value: unknown; effective_from: Date | string; actor: string; reason: string }[]>`
      select distinct on (kind) kind, version, value, effective_from, actor, reason
      from config_versions where effective_from <= ${now.toISOString()}::timestamptz order by kind, version desc`;
    const byKind = new Map(rows.map((r) => [r.kind, r]));
    for (const kind of CONFIG_KINDS) {
      const r = byKind.get(kind);
      if (!r) io.out(`${kind} none in effect`);
      else io.out(`${kind} v${r.version} ${json(r.value)}  (from ${new Date(r.effective_from).toISOString()}, by ${r.actor}: ${r.reason})`);
    }
    return 0;
  } catch (e) {
    return fail(io, `could not read config (${errorCode(e)})`);
  } finally {
    await db.$client.end().catch(() => undefined);
  }
}
