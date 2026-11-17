import postgres from "postgres";
import { migrate } from "../migrate.js";
import { ADMIN_URL, APP_PASSWORD, testDbNames, urlFor } from "./config.js";

/** Vitest globalSetup: builds this package's migrated template database once per run. */
export async function setup(): Promise<void> {
  const { template } = testDbNames();
  const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`drop database if exists ${template} with (force)`);
    await admin.unsafe(`create database ${template}`);
  } finally {
    await admin.end();
  }
  await migrate(urlFor(template), { appPassword: APP_PASSWORD });
}

export default setup;
