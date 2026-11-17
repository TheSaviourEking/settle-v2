import type { UnitOfWork } from "@settle/ports";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { createDb, type Db } from "../db.js";
import { createUnitOfWork } from "../uow.js";
import { ADMIN_URL, TEMPLATE_DB, urlFor } from "./config.js";

export type TestDb = { readonly db: Db; readonly uow: UnitOfWork };

/**
 * Per-worker database `settle_test_${VITEST_POOL_ID}`, cloned from the migrated template
 * (see globalSetup.ts). All tables are truncated before each test. `db` connects as settle_app.
 */
export function useTestDb(): TestDb {
  const name = `settle_test_${process.env.VITEST_POOL_ID ?? "0"}`;
  let state: { db: Db; uow: UnitOfWork; owner: postgres.Sql; tables: string } | undefined;
  const get = () => {
    if (!state) throw new Error("useTestDb() state is only available inside tests");
    return state;
  };

  beforeAll(async () => {
    const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {} });
    try {
      await admin.unsafe(`drop database if exists ${name} with (force)`);
      await admin.unsafe(`create database ${name} template ${TEMPLATE_DB}`);
    } finally {
      await admin.end();
    }
    const url = urlFor(name);
    const owner = postgres(url, { max: 1, onnotice: () => {} });
    const rows = await owner<{ t: string }[]>`
      select quote_ident(tablename) as t from pg_tables
      where schemaname = 'public' and tablename <> 'schema_migrations'`;
    const db = createDb(url);
    state = { db, uow: createUnitOfWork(db), owner, tables: rows.map((r) => r.t).join(", ") };
  });

  beforeEach(async () => {
    const s = get();
    await s.owner.unsafe(`truncate ${s.tables} restart identity cascade`);
  });

  afterAll(async () => {
    await state?.db.$client.end();
    await state?.owner.end();
  });

  return {
    get db() {
      return get().db;
    },
    get uow() {
      return get().uow;
    },
  };
}
