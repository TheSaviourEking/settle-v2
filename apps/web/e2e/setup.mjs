/* global process, console, setInterval */
// Creates the e2e database when missing and migrates it (and the dev-only fake schema), then idles
// so Playwright can treat this process as a web server. Contacts and usernames are unique per test,
// so the database is never truncated.
import { migrateFakes } from "@settle/fakes";
import { migrate } from "@settle/persistence";
import postgres from "postgres";

const name = process.env.E2E_DB_NAME;
const admin = postgres(process.env.E2E_ADMIN_URL, { max: 1, onnotice: () => {} });
try {
  const [row] = await admin`select 1 as one from pg_database where datname = ${name}`;
  if (!row) await admin.unsafe(`create database ${name}`);
} finally {
  await admin.end();
}
await migrate(process.env.DATABASE_URL, { appPassword: process.env.DATABASE_APP_PASSWORD });
await migrateFakes(process.env.DATABASE_URL);

// Every test reaches the api from the same address, and the per-IP limits (10 codes an hour) are
// real. Clear only those counters once per run, never between tests; users and codes are kept.
const owner = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
try {
  await owner`delete from rate_events`;
} finally {
  await owner.end();
}
console.log("e2e.setup.ready");
setInterval(() => {}, 1 << 30);
