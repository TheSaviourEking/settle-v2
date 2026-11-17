import type { Db } from "@settle/persistence";
import postgres from "postgres";
import { readFile } from "node:fs/promises";

/** The only storage the fakes need. Values are JSON-safe (no bigint). Entries are never deleted. */
export interface FakeStore {
  get<T>(ns: string, key: string): Promise<T | undefined>;
  put(ns: string, key: string, value: unknown): Promise<void>;
  /** Atomically increments an integer counter and returns the new value (first call returns 1). */
  incr(ns: string, key: string): Promise<number>;
  /** Insertion order. */
  list<T>(ns: string, keyPrefix?: string): Promise<T[]>;
}

export function memoryStore(): FakeStore {
  const data = new Map<string, Map<string, unknown>>();
  const space = (ns: string) => {
    let m = data.get(ns);
    if (!m) data.set(ns, (m = new Map()));
    return m;
  };
  return {
    get: async <T>(ns: string, key: string) => space(ns).get(key) as T | undefined,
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
