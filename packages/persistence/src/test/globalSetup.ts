import postgres from "postgres";
import { migrate } from "../migrate.js";
import { ADMIN_URL, TEMPLATE_DB, urlFor } from "./config.js";

/** Builds the migrated template database once per test run. */
export default async function setup(): Promise<void> {
  const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`drop database if exists ${TEMPLATE_DB} with (force)`);
    await admin.unsafe(`create database ${TEMPLATE_DB}`);
  } finally {
    await admin.end();
  }
  await migrate(urlFor(TEMPLATE_DB));
}
