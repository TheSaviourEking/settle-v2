import { redact } from "@settle/observability/redact";
import { adminPasswordFrom, appPasswordFrom } from "./appPassword.js";
import { migrateFakes } from "./fakeSchema.js";
import { migrate } from "./migrate.js";

/** What may be printed of anything the migrator says or throws: its message, with values and secrets cut. */
export const printable = (e: unknown): string => String(redact(e instanceof Error ? e.message : String(e)));

/** An error nothing caught must not be printed by Node itself, which would show it whole. Exits 1, as Node would. */
export function installCrashGuards(proc: { on(event: "uncaughtException" | "unhandledRejection", listener: (e: unknown) => void): unknown }, print: (line: string) => void, exit: (code: number) => void): void {
  for (const event of ["uncaughtException", "unhandledRejection"] as const) {
    proc.on(event, (e) => {
      print(printable(e));
      exit(1);
    });
  }
}

const FLAGS = new Set(["--with-fakes", "--no-fakes"]);

/**
 * The `migrate` one-off: the only process that holds DATABASE_URL (the owner connection).
 * `--with-fakes` also creates the fake providers' schema, for environments on PROVIDERS=fake. `--no-fakes`
 * says the opposite explicitly (staging's MIGRATE_ARGS once it runs PROVIDERS=real) and changes nothing else.
 * Returns the line to print. `opts.rotatePassword` is for tests (the login role is cluster-wide).
 */
export async function runMigrator(
  argv: ReadonlyArray<string>,
  env: Record<string, string | undefined>,
  opts: { rotatePassword?: boolean } = {},
): Promise<string> {
  // A bare `--` is what `pnpm run db:migrate -- --with-fakes` may forward.
  const bad = argv.filter((a) => a !== "--" && !FLAGS.has(a));
  if (bad.length > 0) throw new Error(`unknown argument(s): ${bad.join(" ")} (allowed: ${[...FLAGS].join(" ")})`);
  const url = env["DATABASE_URL"];
  if (!url) throw new Error("DATABASE_URL is required (owner connection)");
  const withFakes = argv.includes("--with-fakes");
  if (withFakes && argv.includes("--no-fakes")) throw new Error("--with-fakes and --no-fakes contradict each other");
  // Decided before anything is applied: production never gets the fake schema, and an unset
  // SETTLE_ENV cannot be told apart from production.
  const settleEnv = env["SETTLE_ENV"];
  if (withFakes && settleEnv === "production") throw new Error("--with-fakes is refused when SETTLE_ENV=production");
  if (withFakes && !settleEnv) throw new Error("--with-fakes needs SETTLE_ENV (local, ci or staging)");
  const appPassword = appPasswordFrom(env);
  // Required like DATABASE_APP_PASSWORD; refused before anything is applied.
  const adminPassword = adminPasswordFrom(env);
  const applied = await migrate(url, { appPassword, adminPassword, ...(opts.rotatePassword !== undefined ? { rotatePassword: opts.rotatePassword } : {}) });
  if (withFakes) await migrateFakes(url);
  return `${applied.length ? `applied: ${applied.join(", ")}` : "up to date"}${withFakes ? " (fake schema ready)" : ""}`;
}
