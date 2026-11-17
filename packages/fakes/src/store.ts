import type { Db } from "@settle/persistence";
import postgres from "postgres";
import { readFile } from "node:fs/promises";

/** The only storage the fakes need. Values are JSON-safe (no bigint). Entries are never deleted. */
export interface FakeStore {
  get<T>(ns: string, key: string): Promise<T | undefined>;
  put(ns: string, key: string, value: unknown): Promise<void>;
  /** Atomically increments an integer counter and returns the new value (first call returns 1). */
  incr(ns: string, key: string): Promise<number>;
  /** Stores `value` only if the key is free; returns the value that is stored (the winner's). Atomic. */
  putIfAbsent<T>(ns: string, key: string, value: T): Promise<T>;
  /** Atomically sets an integer counter to max(current, n); never lowers it. */
  raise(ns: string, key: string, n: number): Promise<void>;
  /** Runs `fn` while holding a named mutual-exclusion lock (across processes in Postgres mode). */
  lock<T>(name: string, fn: () => Promise<T>): Promise<T>;
  /** Insertion order. */
  list<T>(ns: string, keyPrefix?: string): Promise<T[]>;
}

export function memoryStore(): FakeStore {
  const data = new Map<string, Map<string, unknown>>();
  const locks = new Map<string, Promise<void>>();
  const space = (ns: string) => {
    let m = data.get(ns);
    if (!m) data.set(ns, (m = new Map()));
    return m;
  };
  return {
    get: async <T>(ns: string, key: string) => {
      const v = space(ns).get(key);
      return v === undefined ? undefined : (structuredClone(v) as T);
    },
    putIfAbsent: async <T>(ns: string, key: string, value: T) => {
      const m = space(ns);
      if (!m.has(key)) m.set(key, structuredClone(value));
      return structuredClone(m.get(key)) as T;
    },
    raise: async (ns, key, n) => {
      const m = space(ns);
      m.set(key, Math.max((m.get(key) as number | undefined) ?? 0, n));
    },
    lock: async <T>(name: string, fn: () => Promise<T>) => {
      const prev = locks.get(name) ?? Promise.resolve();
      const run = prev.then(fn, fn);
      locks.set(name, run.then(() => undefined, () => undefined));
      return run;
    },
    put: async (ns, key, value) => {
      space(ns).set(key, structuredClone(value));
    },
    incr: async (ns, key) => {
      const n = ((space(ns).get(key) as number | undefined) ?? 0) + 1;
      space(ns).set(key, n);
      return n;
    },
    list: async <T>(ns: string, keyPrefix = "") =>
      [...space(ns)].filter(([k]) => k.startsWith(keyPrefix)).map(([, v]) => structuredClone(v) as T),
  };
}

export function postgresStore(db: Db): FakeStore {
  const sql = db.$client;
  return {
    get: async <T>(ns: string, key: string) => {
      const [r] = await sql<{ value: T }[]>`select value from fake.kv where ns = ${ns} and key = ${key}`;
      return r?.value;
    },
    put: async (ns, key, value) => {
      await sql`insert into fake.kv (ns, key, value) values (${ns}, ${key}, ${JSON.stringify(value)}::jsonb)
        on conflict (ns, key) do update set value = excluded.value`;
    },
    putIfAbsent: async <T>(ns: string, key: string, value: T) => {
      await sql`insert into fake.kv (ns, key, value) values (${ns}, ${key}, ${JSON.stringify(value)}::jsonb)
        on conflict (ns, key) do nothing`;
      const [r] = await sql<{ value: T }[]>`select value from fake.kv where ns = ${ns} and key = ${key}`;
      if (!r) throw new Error("fake.kv putIfAbsent lost its row");
      return r.value;
    },
    raise: async (ns, key, n) => {
      await sql`insert into fake.kv (ns, key, value) values (${ns}, ${key}, ${JSON.stringify(n)}::jsonb)
        on conflict (ns, key) do update
          set value = to_jsonb(greatest((fake.kv.value #>> '{}')::bigint, ${n}::bigint))`;
    },
    lock: async <T>(name: string, fn: () => Promise<T>) =>
      // The lock lives on a dedicated connection/transaction; fn's own statements use the pool.
      sql.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtext(${name}))`;
        return fn();
      }) as Promise<T>,
    incr: async (ns, key) => {
      const [r] = await sql<{ value: number }[]>`
        insert into fake.kv (ns, key, value) values (${ns}, ${key}, '1'::jsonb)
        on conflict (ns, key) do update
          set value = to_jsonb((fake.kv.value #>> '{}')::bigint + 1)
        returning value`;
      if (!r) throw new Error("fake.kv incr returned no row");
      return r.value;
    },
    list: async <T>(ns: string, keyPrefix = "") => {
      const rows = await sql<{ value: T }[]>`
        select value from fake.kv where ns = ${ns} and starts_with(key, ${keyPrefix}) order by seq`;
      return rows.map((r) => r.value);
    },
  };
}

export const storeFor = (db?: Db): FakeStore => (db ? postgresStore(db) : memoryStore());

/** Creates schema `fake` (idempotent) and grants settle_app access. Connects as the database owner. */
export async function migrateFakes(ownerUrl: string): Promise<void> {
  const text = await readFile(new URL("../sql/fake.sql", import.meta.url), "utf8");
  const sql = postgres(ownerUrl, { max: 1, onnotice: () => {} });
  try {
    await sql`select pg_advisory_lock(7401032)`;
    await sql.unsafe(text);
    await sql`select pg_advisory_unlock(7401032)`;
  } finally {
    await sql.end();
  }
}
