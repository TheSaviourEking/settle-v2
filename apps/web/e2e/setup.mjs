/* global process, console, setInterval, URL */
// Creates the e2e database when missing and runs the real migrator with --with-fakes (which also
// creates the dev-only fake schema), then idles so Playwright can treat this process as a web
// server. Contacts and usernames are unique per test, so the database is never truncated. Rate limits stay real: each test sends its own x-forwarded-for.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

const name = process.env.E2E_DB_NAME;
// Never run against anything but the e2e database: the check happens before any connection is opened.
if (name !== "settle_e2e" || !process.env.DATABASE_URL?.endsWith("/settle_e2e")) {
  console.error(`e2e.setup.refused: E2E_DB_NAME must be settle_e2e and DATABASE_URL must end in /settle_e2e`);
  process.exit(1);
}
const admin = postgres(process.env.E2E_ADMIN_URL, { max: 1, onnotice: () => {} });
try {
  const [row] = await admin`select 1 as one from pg_database where datname = ${name}`;
  if (!row) await admin.unsafe(`create database ${name}`);
} finally {
  await admin.end();
}
// The same entry point the deploy's `migrate` one-off runs. Only this process holds DATABASE_URL.
const cli = fileURLToPath(new URL("../../../packages/persistence/dist/migrate-cli.js", import.meta.url));
execFileSync(process.execPath, [cli, "--with-fakes"], { stdio: "inherit", env: process.env });

console.log("e2e.setup.ready");
setInterval(() => {}, 1 << 30);
