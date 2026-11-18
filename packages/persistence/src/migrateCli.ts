import { appPasswordFrom } from "./appPassword.js";
import { migrateFakes } from "./fakeSchema.js";
import { migrate } from "./migrate.js";

const FLAGS = new Set(["--with-fakes"]);

/**
 * The `migrate` one-off: the only process that holds DATABASE_URL (the owner connection).
 * `--with-fakes` also creates the fake providers' schema, for environments on PROVIDERS=fake.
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
  const appPassword = appPasswordFrom(env);
  const applied = await migrate(url, { appPassword, ...(opts.rotatePassword !== undefined ? { rotatePassword: opts.rotatePassword } : {}) });
  const withFakes = argv.includes("--with-fakes");
  if (withFakes) await migrateFakes(url);
  return `${applied.length ? `applied: ${applied.join(", ")}` : "up to date"}${withFakes ? " (fake schema ready)" : ""}`;
}
