import postgres from "postgres";
import { migrate } from "../migrate.js";
import { ADMIN_URL, APP_PASSWORD, TEMPLATE_LOCK_ID, testDbNames, urlFor } from "./config.js";

/** Vitest globalSetup: builds this package's migrated template database once per run. */
export async function setup(): Promise<void> {
  const { template } = testDbNames();
  const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {} });
  try {
    // Session-level lock: serialises template builds against clones from any package or process.
    await admin`select pg_advisory_lock(${TEMPLATE_LOCK_ID})`;
    await admin.unsafe(`drop database if exists ${template} with (force)`);
    await admin.unsafe(`create database ${template}`);
    await migrate(urlFor(template), { appPassword: APP_PASSWORD, rotatePassword: false });
  } finally {
    await admin.end(); // releases the lock
  }
}

export default setup;
