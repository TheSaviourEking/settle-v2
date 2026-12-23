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

    async claimSlot(name, at, gapMs) {
      const rows = await tx.execute(sql`
        insert into worker_heartbeats (name, at) values (${name}, ${at.toISOString()}::timestamptz)
        on conflict (name) do update set at = excluded.at
          where worker_heartbeats.at <= excluded.at - make_interval(secs => ${gapMs}::bigint / 1000.0)
        returning 1`);
      return rows.length > 0;
    },

    async purgeBatch(kind, cutoff, limit) {
      const c = cutoff.toISOString();
      // Literal table and column names only: `kind` selects among fixed statements.
      const { table, where } = {
        rate_events: { table: sql`rate_events`, where: sql`rate_events where at < ${c}::timestamptz` },
        sign_in_codes: { table: sql`sign_in_codes`, where: sql`sign_in_codes where expires_at < ${c}::timestamptz` },
        step_up_codes: { table: sql`step_up_codes`, where: sql`step_up_codes where expires_at < ${c}::timestamptz` },
        sessions: { table: sql`sessions`, where: sql`sessions where (expires_at < ${c}::timestamptz or revoked_at < ${c}::timestamptz)
          -- An announced session stays while its browser still has a live one: its "Sign it out" link ends that too.
          and not (not_me_sha256 is not null and exists (
            select 1 from sessions l where l.user_id = sessions.user_id and l.device_sha256 = sessions.device_sha256
              and l.revoked_at is null and l.expires_at > ${c}::timestamptz))` },
        // An attempt waiting on a document a person has not decided yet is kept: its approval must still find it.
        recovery_attempts: {
          table: sql`recovery_attempts`,
          where: sql`recovery_attempts a where a.expires_at < ${c}::timestamptz and not (a.step = 'awaiting_review' and exists (
            select 1 from identity_checks ic where ic.id = a.document_check_id and ic.status in ('pending', 'screen_review', 'review')))`,
        },
        recon_observations: { table: sql`recon_observations`, where: sql`recon_observations where at < ${c}::timestamptz` },
      }[kind];
      const rows = await tx.execute(sql`
        delete from ${table} where ctid in (select ctid from ${where} limit ${limit}) returning 1`);
      return rows.length;
    },
  };
}
