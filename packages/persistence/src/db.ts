import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema/index.js";

export const APP_ROLE = "settle_app";

export type Db = PostgresJsDatabase<typeof schema> & { $client: postgres.Sql };

/**
 * Connects as the restricted app role: every connection starts with `role=settle_app`
 * (equivalent to SET ROLE), so ledger rows cannot be updated or deleted and balances
 * cannot be written directly. The URL's user must be a member of settle_app.
 */
export function createDb(url: string, opts: { max?: number } = {}): Db {
  const client = postgres(url, {
    max: opts.max ?? 10,
    connection: { role: APP_ROLE },
    onnotice: () => {},
  });
  return drizzle(client, { schema });
}

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
