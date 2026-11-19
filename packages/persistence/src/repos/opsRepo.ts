import type { OpsRepo } from "@settle/ports";
import { sql } from "drizzle-orm";
import type { Tx } from "../db.js";

export function createOpsRepo(tx: Tx): OpsRepo {
  return {
    async limitTime(ms) {
      const n = Math.max(1, Math.trunc(ms));
      await tx.execute(sql.raw(`set local statement_timeout = ${n}`));
      await tx.execute(sql.raw(`set local lock_timeout = ${n}`));
    },

    async ping() {
      await tx.execute(sql`select 1`);
    },

    async heartbeat(name, at) {
      await tx.execute(sql`
        insert into worker_heartbeats (name, at) values (${name}, ${at.toISOString()}::timestamptz)
        on conflict (name) do update set at = excluded.at`);
    },

    async heartbeats() {
      const rows = await tx.execute<{ name: string; at: Date | string }>(sql`select name, at from worker_heartbeats`);
      return Object.fromEntries(rows.map((r) => [r.name, new Date(r.at)]));
    },

    async purgeBatch(kind, cutoff, limit) {
      const c = cutoff.toISOString();
      // Literal table and column names only: `kind` selects among four fixed statements.
      const where =
        kind === "rate_events"
          ? sql`rate_events where at < ${c}::timestamptz`
          : kind === "sign_in_codes"
            ? sql`sign_in_codes where expires_at < ${c}::timestamptz`
            : kind === "step_up_codes"
              ? sql`step_up_codes where expires_at < ${c}::timestamptz`
              : sql`sessions where expires_at < ${c}::timestamptz or revoked_at < ${c}::timestamptz`;
      const table =
        kind === "rate_events"
          ? sql`rate_events`
          : kind === "sign_in_codes"
            ? sql`sign_in_codes`
            : kind === "step_up_codes"
              ? sql`step_up_codes`
              : sql`sessions`;
      const rows = await tx.execute(sql`
        delete from ${table} where ctid in (select ctid from ${where} limit ${limit}) returning 1`);
      return rows.length;
    },
  };
}
