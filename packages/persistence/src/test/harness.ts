import type { UnitOfWork } from "@settle/ports";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { createDb, type Db } from "../db.js";
import { createUnitOfWork } from "../uow.js";
import { testCipher } from "./cipher.js";
import { migrate } from "../migrate.js";
import { ADMIN_URL, APP_LOGIN, APP_PASSWORD, TEMPLATE_LOCK_ID, testDbNames, urlFor } from "./config.js";

/** `db`/`uow` connect as settle_app_login; `owner` is the database owner (for setup and probes). */
export type TestDb = {
  readonly db: Db;
  readonly uow: UnitOfWork;
  readonly owner: postgres.Sql;
  /** Connection URL of this worker's database as the owner (for DDL such as test-only schemas). */
  readonly ownerUrl: string;
};

/**
 * Per-package, per-worker database (see `testDbNames`), cloned from the package's migrated
 * template (see globalSetup.ts). All tables are truncated before each test.
 */
export function useTestDb(): TestDb {
  const { template, worker: name } = testDbNames();
  let state: { db: Db; uow: UnitOfWork; owner: postgres.Sql; ownerUrl: string; tables: string } | undefined;
  const get = () => {
    if (!state) throw new Error("useTestDb() state is only available inside tests");
    return state;
  };

  beforeAll(async () => {
    const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {} });
    try {
      // Same lock as globalSetup: never clone while any package is (re)building its template.
      await admin`select pg_advisory_lock(${TEMPLATE_LOCK_ID})`;
      await admin.unsafe(`drop database if exists ${name} with (force)`);
      await admin.unsafe(`create database ${name} template ${template}`);
    } finally {
      await admin.end(); // releases the lock
    }
    const url = urlFor(name);
    // Re-applies database-level hardening: CREATE DATABASE does not copy database ACLs.
    await migrate(url, { appPassword: APP_PASSWORD, rotatePassword: false });
    const owner = postgres(url, { max: 1, onnotice: () => {} });
    const rows = await owner<{ t: string }[]>`
      select quote_ident(tablename) as t from pg_tables
      where schemaname = 'public' and tablename <> 'schema_migrations'`;
    const db = createDb(urlFor(name, { name: APP_LOGIN, password: APP_PASSWORD }));
    state = { db, uow: createUnitOfWork(db, { cipher: testCipher() }), owner, ownerUrl: url, tables: rows.map((r) => r.t).join(", ") };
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
    get owner() {
      return get().owner;
    },
    get ownerUrl() {
      return get().ownerUrl;
    },
  };
}
