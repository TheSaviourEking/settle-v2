/* global process, console, setInterval, URL */
// Also invites the console admins the admin specs join with (one per role, new every run), through the same
// `ops:admin:invite` CLI an operator runs, and writes their join links to E2E_ADMIN_INVITES.
// Creates the e2e database when missing and runs the real migrator with --with-fakes (which also
// creates the dev-only fake schema), then idles so Playwright can treat this process as a web
// server. Contacts and usernames are unique per test, so the database is never truncated. Rate limits stay real: each test sends its own x-forwarded-for.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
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
// DATABASE_ADMIN_PASSWORD gives settle_admin_login the password admin-api connects with.
execFileSync(process.execPath, [cli, "--with-fakes"], { stdio: "inherit", env: process.env });

const inviteCli = fileURLToPath(new URL("../../../tools/ops/dist/admin-invite-cli.js", import.meta.url));
const run = Date.now().toString(36);
const NAMES = { owner: "Olu Owner", operations: "Ope Operations", support: "Sade Support" };
const links = {};
for (const [role, name] of Object.entries(NAMES)) {
  const out = execFileSync(process.execPath, [inviteCli, `e2e-${role}-${run}@example.com`, "--name", name, "--role", role, "--note", "e2e console tests", "--yes"], {
    env: { ...process.env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  const link = /join link \(48 hours, once\): (\S+)/.exec(out)?.[1];
  if (!link) {
    console.error(`e2e.setup.refused: no join link for the ${role} invite`);
    process.exit(1);
  }
  links[role] = link;
}
// Only the links, never printed: a join link is a credential.
writeFileSync(process.env.E2E_ADMIN_INVITES, JSON.stringify(links), { mode: 0o600 });

console.log("e2e.setup.ready");
setInterval(() => {}, 1 << 30);
