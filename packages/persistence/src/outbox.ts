import { newId } from "@settle/contracts";
import { OUTBOX_MAX_DEFER_MS, type OutboxRepo } from "@settle/ports";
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
 * crash) is claimable again, so delivery is at-least-once: handlers must be idempotent. `only` and `except` split the
 * queue by topic into lanes, so a slow sender in one never holds up the other.
 */
export async function claimBatch(
  db: Db,
  opts: { limit: number; leaseMs: number; workerId: string; only?: readonly string[]; except?: readonly string[] },
): Promise<OutboxMessage[]> {
  boundedInt("limit", opts.limit);
  boundedInt("leaseMs", opts.leaseMs, MAX_LEASE_MS);
  const rows = await db.execute<OutboxMessage>(sql`
    with picked as (
      select id from outbox
      where status = 'pending' and available_at <= now() and (leased_until is null or leased_until < now())
        ${opts.only ? sql`and topic in (${topicList(opts.only)})` : sql``}
        ${opts.except ? sql`and topic not in (${topicList(opts.except)})` : sql``}
      order by available_at, id
      limit ${opts.limit}
      for update skip locked
    ), leased as (
      update outbox o
      set leased_until = now() + make_interval(secs => ${opts.leaseMs}::bigint / 1000.0), leased_by = ${opts.workerId}
      from picked
      where o.id = picked.id
      returning o.id, o.topic, o.key, o.payload, o.attempts, o.available_at
    )
    select id, topic, key, payload, attempts from leased order by available_at, id`);
  return rows.map((r) => ({ id: r.id, topic: r.topic, key: r.key, payload: r.payload, attempts: r.attempts }));
}

/**
 * Marks a pending message delivered. No-op if it is already done or dead, or if `workerId` no longer
 * holds the lease (it expired and another worker claimed the message): complete, fail and defer are
 * all fenced on ownership, so a late worker can never overwrite the current owner's outcome.
 */
export async function complete(db: Db, id: string, workerId: string): Promise<void> {
  await db.execute(sql`
    update outbox set status = 'done', leased_until = null, leased_by = null
    where id = ${id} and status = 'pending' and leased_by = ${workerId}`);
}

/**
 * Retry later without counting a failure (e.g. a deposit still short of confirmations):
 * releases the lease and makes the message due again `delayMs` from now (database time).
 * Re-enqueueing the same topic+key would be a no-op, and `complete` would then drop it.
 * No-op if the message is already done or dead.
 */
export async function defer(db: Db, id: string, delayMs: number, workerId: string): Promise<void> {
  boundedInt("delayMs", delayMs, OUTBOX_MAX_DEFER_MS);
  await db.execute(sql`
    update outbox set
      available_at = now() + make_interval(secs => ${delayMs}::bigint / 1000.0),
      leased_until = null,
      leased_by = null
    where id = ${id} and status = 'pending' and leased_by = ${workerId}`);
}

/**
 * Records a failed delivery and releases the lease. Retries after min(2^attempts s, 15 min),
 * where attempts includes this failure, or after `retryInMs` when the caller sets its own pace; at `maxAttempts` the message is dead (never retried).
 * No-op if the message is already done or dead. Returns the message's new status, or "lost" when this
 * worker no longer held it (nothing changed), so the caller can react to a dead-letter.
 */
export async function fail(
  db: Db,
  id: string,
  error: string,
  opts: { maxAttempts: number; workerId: string; retryInMs?: number | undefined },
): Promise<"pending" | "dead" | "lost"> {
  boundedInt("maxAttempts", opts.maxAttempts);
  if (opts.retryInMs !== undefined) boundedInt("retryInMs", opts.retryInMs);
  const wait =
    opts.retryInMs === undefined
      ? sql`least(interval '1 second' * power(2, least(attempts + 1, 10)), interval '15 minutes')`
      : sql`make_interval(secs => ${opts.retryInMs}::bigint / 1000.0)`;
  // The exponent is capped (2^10 s > 15 min) so the power never overflows.
  const rows = await db.execute<{ status: "pending" | "dead" }>(sql`
    update outbox set
      attempts = attempts + 1,
      last_error = ${error},
      leased_until = null,
      leased_by = null,
      status = case when attempts + 1 >= ${opts.maxAttempts}::int then 'dead' else 'pending' end,
      available_at = case
        when attempts + 1 >= ${opts.maxAttempts}::int then available_at
        else now() + ${wait}
      end
    where id = ${id} and status = 'pending' and leased_by = ${opts.workerId}
    returning status`);
  return rows[0]?.status ?? "lost";
}

const topicList = (topics: readonly string[]) => sql.join(topics.map((t) => sql`${t}`), sql`, `);

const MAX_LEASE_MS = 3_600_000; // 1 h
const MAX_INT4 = 2_147_483_647;

function boundedInt(name: string, n: number, max = MAX_INT4): void {
  if (!Number.isSafeInteger(n) || n < 1 || n > max) {
    throw new RangeError(`${name} must be an integer in [1, ${max}], got ${n}`);
  }
}
