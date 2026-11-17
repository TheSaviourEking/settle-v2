import { newId } from "@settle/contracts";
import type { OutboxRepo } from "@settle/ports";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "./db.js";
import { outbox } from "./schema/index.js";

/** `attempts` counts failures before this claim. */
export type OutboxMessage = { id: string; topic: string; key: string; payload: unknown; attempts: number };

/** Enqueue runs in the caller's unit of work, so the message commits or rolls back with it. */
export function createOutboxRepo(tx: Tx): OutboxRepo {
  return {
    async enqueue({ topic, key, payload, availableAt }) {
      await tx
        .insert(outbox)
        .values({
          id: newId(),
          topic,
          key,
          payload: sql`${toJson(payload)}::jsonb`,
          ...(availableAt ? { availableAt } : {}),
        })
        .onConflictDoNothing({ target: [outbox.topic, outbox.key] });
    },
  };
}

/** JSON text for `payload`. Throws on a bigint (JSON has no exact integer type for it). */
function toJson(payload: unknown): string {
  const json = JSON.stringify(payload, (key, value: unknown) => {
    if (typeof value === "bigint") {
      throw new TypeError(`outbox payload has a bigint at ${JSON.stringify(key)}; stringify it before enqueue`);
    }
    return value;
  });
  if (json === undefined) throw new TypeError("outbox payload is not JSON-serializable");
  return json;
}

// The worker side runs outside any unit of work: each call is one autocommitted statement,
// and all times are database time (now()), never the JS clock.

/**
 * Leases up to `limit` due messages for `leaseMs`, oldest first. Concurrent claimers never get
 * the same message: rows are locked FOR UPDATE SKIP LOCKED, and a row another claimer leased
 * in the meantime fails the re-checked lease condition. A message whose lease expires (worker
 * crash) is claimable again, so delivery is at-least-once: handlers must be idempotent.
 */
export async function claimBatch(
  db: Db,
  opts: { limit: number; leaseMs: number; workerId: string },
): Promise<OutboxMessage[]> {
  positiveInt("limit", opts.limit);
  positiveInt("leaseMs", opts.leaseMs);
  const rows = await db.execute<OutboxMessage>(sql`
    with picked as (
      select id from outbox
      where status = 'pending' and available_at <= now() and (leased_until is null or leased_until < now())
      order by available_at, id
      limit ${opts.limit}
      for update skip locked
    ), leased as (
      update outbox o
      set leased_until = now() + ${opts.leaseMs}::int * interval '1 millisecond', leased_by = ${opts.workerId}
      from picked
      where o.id = picked.id
      returning o.id, o.topic, o.key, o.payload, o.attempts, o.available_at
    )
    select id, topic, key, payload, attempts from leased order by available_at, id`);
  return rows.map((r) => ({ id: r.id, topic: r.topic, key: r.key, payload: r.payload, attempts: r.attempts }));
}

/** Marks a pending message delivered. No-op if it is already done or dead. */
export async function complete(db: Db, id: string): Promise<void> {
  await db.execute(sql`
    update outbox set status = 'done', leased_until = null
    where id = ${id} and status = 'pending'`);
}

/**
 * Records a failed delivery and releases the lease. Retries after min(2^attempts s, 15 min),
 * where attempts includes this failure; at `maxAttempts` the message is dead (never retried).
 * No-op if the message is already done or dead.
 */
export async function fail(db: Db, id: string, error: string, opts: { maxAttempts: number }): Promise<void> {
  positiveInt("maxAttempts", opts.maxAttempts);
  // The exponent is capped (2^10 s > 15 min) so the power never overflows.
  await db.execute(sql`
    update outbox set
      attempts = attempts + 1,
      last_error = ${error},
      leased_until = null,
      leased_by = null,
      status = case when attempts + 1 >= ${opts.maxAttempts}::int then 'dead' else 'pending' end,
      available_at = case
        when attempts + 1 >= ${opts.maxAttempts}::int then available_at
        else now() + least(interval '1 second' * power(2, least(attempts + 1, 10)), interval '15 minutes')
      end
    where id = ${id} and status = 'pending'`);
}

function positiveInt(name: string, n: number): void {
  if (!Number.isSafeInteger(n) || n < 1) throw new RangeError(`${name} must be a positive integer, got ${n}`);
}
