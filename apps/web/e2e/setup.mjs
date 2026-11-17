/* global process, console, setInterval */
// Creates the e2e database when missing and migrates it (and the dev-only fake schema), then idles
// so Playwright can treat this process as a web server. Contacts and usernames are unique per test,
// so the database is never truncated. Rate limits stay real: each test sends its own x-forwarded-for.
import { migrateFakes } from "@settle/fakes";
import { migrate } from "@settle/persistence";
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
await migrate(process.env.DATABASE_URL, { appPassword: process.env.DATABASE_APP_PASSWORD });
await migrateFakes(process.env.DATABASE_URL);

console.log("e2e.setup.ready");
setInterval(() => {}, 1 << 30);
