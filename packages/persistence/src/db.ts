import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema/index.js";

export type Db = PostgresJsDatabase<typeof schema> & { $client: postgres.Sql };

/**
 * `url` is the app connection (DATABASE_APP_URL): a LOGIN role that is a member of settle_app,
 * such as settle_app_login. Never the owner: the app must hold no privilege it could SET ROLE back to.
 */
export function createDb(url: string, opts: { max?: number } = {}): Db {
  const client = postgres(url, { max: opts.max ?? 10, onnotice: () => {} });
  return drizzle(client, { schema });
}

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
