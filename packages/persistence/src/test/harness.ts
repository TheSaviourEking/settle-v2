import { newId } from "@settle/contracts";
import type { Logger, UnitOfWork } from "@settle/ports";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { createDb, type Db } from "../db.js";
import { createUnitOfWork } from "../uow.js";
import { testCipher } from "./cipher.js";
import { migrate } from "../migrate.js";
import { ADMIN_LOGIN, ADMIN_LOGIN_PASSWORD, ADMIN_URL, APP_LOGIN, APP_PASSWORD, TEMPLATE_LOCK_ID, testDbNames, urlFor, usedComment } from "./config.js";

/** Tests that assert on alerts build their own unit of work with a recording logger. */
const silentLog: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => silentLog };

/**
 * `db`/`uow` connect as settle_app_login; `adminDb`/`adminUow` as settle_admin_login (the admin service's login, D12);
 * `owner` is the database owner (for setup and probes).
 */
export type TestDb = {
  readonly db: Db;
  readonly uow: UnitOfWork;
  readonly adminDb: Db;
  readonly adminUow: UnitOfWork;
  readonly owner: postgres.Sql;
  /** Connection URL of this worker's database as the owner (for DDL such as test-only schemas). */
  readonly ownerUrl: string;
};

/** A signed-in device with push on, as subscribing would leave it. Returns its session. */
export async function pushOn(t: TestDb, userId: string): Promise<string> {
  const sessionId = newId();
  await t.owner`insert into sessions (id, user_id, token_sha256, user_agent, expires_at) values (${sessionId}, ${userId}, ${sessionId}, 'ua', '2100-01-01')`;
  await t.owner`insert into push_subscriptions (id, user_id, session_id, endpoint, p256dh, auth, created_at)
    values (${newId()}, ${userId}, ${sessionId}, ${`https://fcm.googleapis.com/fcm/send/${sessionId}`}, 'p', 'a', now())`;
  return sessionId;
}

/** The queued pushes' keys, in order. */
export async function pushKeys(t: TestDb): Promise<string[]> {
  return (await t.owner<{ key: string }[]>`select key from outbox where topic = 'notify.push' order by created_at, key`).map((r) => r.key);
}

/**
 * Per-package, per-worker database (see `testDbNames`), cloned from the package's migrated
 * template (see globalSetup.ts). All tables are truncated before each test.
 */
export function useTestDb(): TestDb {
  const { template, worker: name } = testDbNames();
  let state:
    | { db: Db; uow: UnitOfWork; adminDb: Db; adminUow: UnitOfWork; owner: postgres.Sql; ownerUrl: string; tables: string; guards: Array<{ table: string; trigger: string }> }
    | undefined;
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
      // When this run last used its databases: the leftover sweep never drops a run used within the day.
      const used = usedComment(Date.now());
      for (const d of [template, name]) await admin.unsafe(`comment on database ${d} is '${used}'`);
    } finally {
      await admin.end(); // releases the lock
    }
    const url = urlFor(name);
    // Re-applies database-level hardening: CREATE DATABASE does not copy database ACLs.
    await migrate(url, { appPassword: APP_PASSWORD, adminPassword: ADMIN_LOGIN_PASSWORD, rotatePassword: false });
    const owner = postgres(url, { max: 1, onnotice: () => {} });
    const rows = await owner<{ t: string }[]>`
      select quote_ident(tablename) as t from pg_tables
      where schemaname = 'public' and tablename <> 'schema_migrations'`;
    // Append-only tables refuse TRUNCATE even for the owner: their truncate triggers are switched off
    // for the reset only, inside its transaction.
    const guards = await owner<{ t: string; g: string }[]>`
      select quote_ident(c.relname) as t, quote_ident(tg.tgname) as g from pg_trigger tg
      join pg_class c on c.oid = tg.tgrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and not tg.tgisinternal and (tg.tgtype & 32) <> 0`;
    const db = createDb(urlFor(name, { name: APP_LOGIN, password: APP_PASSWORD }));
    // Connects lazily: a file that never uses it opens no connection.
    const adminDb = createDb(urlFor(name, { name: ADMIN_LOGIN, password: ADMIN_LOGIN_PASSWORD }), { max: 2 });
    state = {
      db,
      uow: createUnitOfWork(db, { cipher: testCipher(), log: silentLog }),
      adminDb,
      adminUow: createUnitOfWork(adminDb, { cipher: testCipher(), log: silentLog }),
      owner,
      ownerUrl: url,
      tables: rows.map((r) => r.t).join(", "),
      guards: guards.map((r) => ({ table: r.t, trigger: r.g })),
    };
  });

  beforeEach(async () => {
    const s = get();
    await s.owner.begin(async (q) => {
      for (const g of s.guards) await q.unsafe(`alter table ${g.table} disable trigger ${g.trigger}`);
      await q.unsafe(`truncate ${s.tables} restart identity cascade`);
      for (const g of s.guards) await q.unsafe(`alter table ${g.table} enable trigger ${g.trigger}`);
    });
  });

  afterAll(async () => {
    await state?.db.$client.end();
    await state?.adminDb.$client.end();
    await state?.owner.end();
  });

  return {
    get db() {
      return get().db;
    },
    get uow() {
      return get().uow;
    },
    get adminDb() {
      return get().adminDb;
    },
    get adminUow() {
      return get().adminUow;
    },
    get owner() {
      return get().owner;
    },
    get ownerUrl() {
      return get().ownerUrl;
    },
  };
}
