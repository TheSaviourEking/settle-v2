import { newId, usd, type PayoutState } from "@settle/contracts";
import { RECON_OBSERVATION_RETENTION_MS, ReconRunNotRunningError, type ReconCase, type ReconCaseEvent, type ReconObservation, type ReconRepo, type ReconRun } from "@settle/ports";
import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Tx } from "../db.js";
import { outbox, payouts, reconCaseEvents, reconCases, reconObservations, reconRuns } from "../schema/index.js";
import { UUID } from "./uuid.js";

/** The actor of the worker's own case events. */
const RECON_ACTOR = "recon";

/** Postgres's unique_violation. */
const UNIQUE_VIOLATION = "23505";

/** The Postgres error code, on the error or on the driver error it wraps. */
function pgCode(e: unknown): string | undefined {
  const own = (e as { code?: unknown } | null)?.code;
  if (typeof own === "string") return own;
  const cause = (e as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof cause === "string" ? cause : undefined;
}

const iso = (d: Date) => d.toISOString();
const big = (v: string | number | bigint) => BigInt(v);

const toRun = (r: typeof reconRuns.$inferSelect): ReconRun => ({
  id: r.id,
  label: r.label,
  trigger: r.trigger,
  requestedBy: r.requestedBy,
  requestedAt: r.requestedAt,
  startedAt: r.startedAt,
  finishedAt: r.finishedAt,
  status: r.status,
  blockNumber: r.blockNumber,
  walletsChecked: r.walletsChecked,
  walletsUnchecked: r.walletsUnchecked,
  found: r.found,
  opened: r.opened,
  errorCode: r.errorCode,
  ledgerTotal: r.ledgerTotal === null ? null : usd(r.ledgerTotal),
  chainTotal: r.chainTotal === null ? null : usd(r.chainTotal),
});

export const toCase = (r: typeof reconCases.$inferSelect): ReconCase => ({
  id: r.id,
  serial: r.serial,
  kind: r.kind,
  subjectKey: r.subjectKey,
  userId: r.userId,
  severity: r.severity,
  status: r.status,
  amount: r.amount,
  ledger: r.ledger,
  chain: r.chain,
  openedRunId: r.openedRunId,
  lastRunId: r.lastRunId,
  openedAt: r.openedAt,
  clearedAt: r.clearedAt,
  escalatedBy: r.escalatedBy,
  escalatedAt: r.escalatedAt,
  resolvedBy: r.resolvedBy,
  resolvedAt: r.resolvedAt,
  resolutionNote: r.resolutionNote,
  adjustmentId: r.adjustmentId,
});

const s = (v: bigint | null) => (v === null ? null : v.toString());

export function createReconRepo(tx: Tx): ReconRepo {
  const appendEvent = async (caseId: string, e: { at: Date; actor: string; event: ReconCaseEvent["event"]; detail?: Record<string, unknown> }) => {
    await tx.insert(reconCaseEvents).values({ id: newId(), caseId, at: e.at, actor: e.actor, event: e.event, detail: e.detail ?? {} });
  };

  /**
   * Holds the run row (FOR SHARE) for the rest of the transaction and throws unless it is still running: a run marked
   * abandoned by a later start writes nothing more, and the abandoning update waits for a write already under way.
   */
  const fence = async (runId: string) => {
    const rows = await tx.execute(sql`select 1 from recon_runs where id = ${runId} and status = 'running' for share`);
    if (rows.length !== 1) throw new ReconRunNotRunningError(runId);
  };

  return {
    async requestRun({ id, requestedBy, at }) {
      // Absorbs every key: the id, and the one-requested index.
      const rows = await tx
        .insert(reconRuns)
        .values({ id, trigger: "manual", requestedBy, requestedAt: at, status: "requested" })
        .onConflictDoNothing()
        .returning({ id: reconRuns.id });
      return rows.length === 1;
    },

    async lockRunRequests() {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"recon:run-request"}, 0))`);
    },

    async queuedRunRequests(topic) {
      const rows = await tx
        .select({ payload: outbox.payload })
        .from(outbox)
        .where(and(eq(outbox.topic, topic), eq(outbox.status, "pending")))
        .orderBy(asc(outbox.createdAt), asc(outbox.id));
      return rows.map((r) => r.payload);
    },

    async activeRun() {
      const [row] = await tx
        .select({ id: reconRuns.id, status: reconRuns.status })
        .from(reconRuns)
        .where(inArray(reconRuns.status, ["requested", "running"]))
        .orderBy(sql`${reconRuns.status} = 'running' desc`)
        .limit(1);
      return row ? { id: row.id, status: row.status as "requested" | "running" } : null;
    },

    async nextRequested() {
      const [row] = await tx
        .select({ id: reconRuns.id, requestedBy: reconRuns.requestedBy })
        .from(reconRuns)
        .where(eq(reconRuns.status, "requested"))
        .limit(1);
      return row && row.requestedBy !== null ? { id: row.id, requestedBy: row.requestedBy } : null;
    },

    async startRun({ id, label, trigger, requestedBy, startedAt, staleBefore }) {
      // 1. A run left running by a crashed worker, past its deadline plus 5 minutes, is abandoned (D5).
      await tx
        .update(reconRuns)
        .set({ status: "failed", errorCode: "abandoned", finishedAt: startedAt })
        .where(and(eq(reconRuns.status, "running"), sql`${reconRuns.startedAt} < ${iso(staleBefore)}::timestamptz`));
      // 2. In a savepoint: a run still running makes the update below fail on recon_runs_one_running, and the
      // caller's transaction (with step 1) must stay usable.
      try {
        return await tx.transaction(async (sp) => {
          const started = await sp
            .update(reconRuns)
            .set({ status: "running", label, startedAt })
            .where(and(eq(reconRuns.id, id), eq(reconRuns.status, "requested")))
            .returning({ id: reconRuns.id });
          if (started.length === 1) return true;
          const inserted = await sp
            .insert(reconRuns)
            .values({ id, label, trigger, requestedBy, requestedAt: trigger === "manual" ? startedAt : null, startedAt, status: "running" })
            .onConflictDoNothing()
            .returning({ id: reconRuns.id });
          return inserted.length === 1;
        });
      } catch (e) {
        if (pgCode(e) === UNIQUE_VIOLATION) return false;
        throw e;
      }
    },

    async finishRun(id, r) {
      const rows = await tx
        .update(reconRuns)
        .set({
          status: r.status,
          finishedAt: r.finishedAt,
          blockNumber: r.blockNumber,
          walletsChecked: r.walletsChecked,
          walletsUnchecked: r.walletsUnchecked,
          found: r.found,
          opened: r.opened,
          errorCode: r.errorCode,
          ledgerTotal: r.ledgerTotal,
          chainTotal: r.chainTotal,
        })
        .where(and(eq(reconRuns.id, id), eq(reconRuns.status, "running")))
        .returning({ id: reconRuns.id });
      return rows.length === 1;
    },

    async recentRuns(limit) {
      const rows = await tx
        .select()
        .from(reconRuns)
        .orderBy(sql`coalesce(${reconRuns.startedAt}, ${reconRuns.requestedAt}) desc`, desc(reconRuns.id))
        .limit(limit);
      return rows.map(toRun);
    },

    async lastFinished(n) {
      const rows = await tx
        .select({ id: reconRuns.id, status: reconRuns.status, finishedAt: reconRuns.finishedAt, errorCode: reconRuns.errorCode })
        .from(reconRuns)
        .where(inArray(reconRuns.status, ["completed", "partial", "failed"]))
        .orderBy(desc(reconRuns.finishedAt), desc(reconRuns.id))
        .limit(n);
      return rows.map((r) => ({ id: r.id, status: r.status as "completed" | "partial" | "failed", finishedAt: r.finishedAt as Date, errorCode: r.errorCode }));
    },

    async lastHeld() {
      const [r] = await tx
        .select()
        .from(reconRuns)
        .where(inArray(reconRuns.status, ["completed", "partial"]))
        .orderBy(desc(reconRuns.finishedAt), desc(reconRuns.id))
        .limit(1);
      if (!r) return null;
      return {
        ledgerTotal: r.ledgerTotal === null ? null : usd(r.ledgerTotal),
        chainTotal: r.chainTotal === null ? null : usd(r.chainTotal),
        walletsUnchecked: r.walletsUnchecked,
        finishedAt: r.finishedAt as Date,
        label: r.label,
      };
    },

    async previousReading(kind, subjectKey, beforeStartedAt) {
      const rows = await tx.execute<{ direction: string | null }>(sql`
        select (select o.direction from recon_observations o
                where o.run_id = r.id and o.kind = ${kind} and o.subject_key = ${subjectKey}) as direction
        from recon_runs r
        where r.status in ('completed', 'partial')
          and r.started_at < ${iso(beforeStartedAt)}::timestamptz
          and r.started_at >= ${iso(new Date(beforeStartedAt.getTime() - RECON_OBSERVATION_RETENTION_MS))}::timestamptz
          and not exists (select 1 from recon_observations u
                          where u.run_id = r.id and u.subject_key = ${subjectKey} and u.direction = 'unchecked')
        order by r.started_at desc, r.id desc
        limit 1`);
      const [row] = rows;
      if (!row) return null;
      const d = row.direction;
      return { direction: d === "shortfall" || d === "surplus" ? d : "none" };
    },

    async reconWallets(chain) {
      const rows = await tx.execute<{ user_id: string; provider: string; provider_account_id: string; address: string }>(sql`
        select a.user_id, w.provider, w.provider_account_id, a.address
        from wallet_addresses a
        join wallet_accounts w on w.user_id = a.user_id and w.provider_account_id = a.provider_account_id
        where a.chain = ${chain}
        order by a.user_id, a.address`);
      return rows.map((r) => ({ userId: r.user_id, provider: r.provider, providerAccountId: r.provider_account_id, address: r.address }));
    },

    async holderBalances() {
      // Holders are debit-normal: the display balance is the raw sum.
      const rows = await tx.execute<{ key: string; sum: string }>(sql`
        select b.account_key as key, b.sum::text as sum
        from account_balances b join ledger_accounts a on a.key = b.account_key
        where a.kind = 'holder'`);
      return new Map(rows.map((r) => [r.key, usd(big(r.sum))]));
    },

    async feeWalletBalance() {
      // settle_fee_wallet is debit-normal: the display balance is the raw sum.
      const rows = await tx.execute<{ sum: string }>(sql`
        select coalesce((select b.sum from account_balances b where b.account_key = 'settle:fee_wallet'), 0)::text as sum`);
      return usd(big(rows[0]?.sum ?? "0"));
    },

    async inFlightByHolder(feeAllowance) {
      const rows = await tx.execute<{ holder: string; total: string }>(sql`
        with items as (
          select p.user_id, p.amount_usd + ${feeAllowance.toString()}::numeric as amount
          from payouts p
          where (p.state in ('funding', 'funding_unknown', 'funded', 'processing', 'returning')
                 -- needs_review is reached before funding too (rates drifted at initiate): count it only when money
                 -- may have left: it was funded, funding started, a transfer was recorded, or the provider pulls it.
                 or (p.state = 'needs_review' and (p.funded_at is not null or p.funding_from_block is not null
                                                   or p.transfer_ref is not null or p.transfer_tx_hash is not null
                                                   or p.funding_mode = 'from_account')))
            and not exists (select 1 from journal_entries e
                            where e.idempotency_key in ('payout:' || p.id || ':complete', 'payout:' || p.id || ':sent', 'payout:' || p.id || ':late_sent'))
          union all
          select t.user_id, t.amount_usd + t.buffer_usd
          from transfers t
          where t.state in ('sending', 'send_unknown', 'send_unseen')
          union all
          select t.user_id, t.buffer_usd
          from transfers t
          where t.state = 'sent'
            and not exists (select 1 from journal_entries e where e.idempotency_key = 'transfer:' || t.id || ':complete')
        )
        -- The holder the money leaves from: the account of the user's Base address, as payoutHolder posts it. One
        -- address per user (the lowest, should there ever be two), so no item is counted twice.
        select 'holder:' || w.provider || ':' || w.provider_account_id || ':USDC' as holder, sum(i.amount)::text as total
        from items i
        join lateral (select a.provider_account_id from wallet_addresses a
                      where a.user_id = i.user_id and a.chain = 'base' order by a.address limit 1) src on true
        join wallet_accounts w on w.user_id = i.user_id and w.provider_account_id = src.provider_account_id
        group by 1`);
      return new Map(rows.filter((r) => big(r.total) > 0n).map((r) => [r.holder, usd(big(r.total))]));
    },

    async negativeUserBalances() {
      // User accounts are credit-normal: below zero is a positive raw sum.
      const rows = await tx.execute<{ key: string; sum: string }>(sql`
        select b.account_key as key, b.sum::text as sum
        from account_balances b join ledger_accounts a on a.key = b.account_key
        where a.kind in ('user_available', 'user_reserved') and b.sum > 0
        order by b.account_key`);
      return rows.map((r) => ({ accountKey: r.key, userId: r.key.split(":")[1] ?? "", amount: usd(big(r.sum)) }));
    },

    async reserveMismatches() {
      const rows = await tx.execute<{ user_id: string; reserved: string; open: string }>(sql`
        with reserved as (
          select split_part(b.account_key, ':', 2) as user_id, -b.sum as reserved
          from account_balances b join ledger_accounts a on a.key = b.account_key
          where a.kind = 'user_reserved'
        ),
        held as (
          select p.user_id::text as user_id, -po.amount as amount
          from payouts p
          join journal_entries e on e.idempotency_key in ('payout:' || p.id || ':reserve', 'payout:' || p.id || ':release',
                                                          'payout:' || p.id || ':sent', 'payout:' || p.id || ':complete')
          join postings po on po.entry_id = e.id and po.account_key = 'user:' || p.user_id || ':reserved'
          where p.state not in ('completed', 'failed', 'returned')
          union all
          select t.user_id::text, -po.amount
          from transfers t
          join journal_entries e on e.idempotency_key in ('transfer:' || t.id || ':reserve', 'transfer:' || t.id || ':release',
                                                          'transfer:' || t.id || ':sent', 'transfer:' || t.id || ':complete')
          join postings po on po.entry_id = e.id and po.account_key = 'user:' || t.user_id || ':reserved'
          where t.state not in ('completed', 'failed')
        ),
        open as (select user_id, sum(amount) as open from held group by user_id)
        select coalesce(r.user_id, o.user_id) as user_id, coalesce(r.reserved, 0)::text as reserved, coalesce(o.open, 0)::text as open
        from reserved r full join open o on o.user_id = r.user_id
        where coalesce(r.reserved, 0) <> coalesce(o.open, 0)
        order by 1`);
      return rows.map((r) => ({ userId: r.user_id, reserved: usd(big(r.reserved)), open: usd(big(r.open)) }));
    },

    async payoutsToReconcile(terminalBefore, limit) {
      const rows = await tx
        .select({ id: payouts.id, state: payouts.state, initiatedAt: payouts.initiatedAt })
        .from(payouts)
        .where(
          and(
            inArray(payouts.state, ["completed", "failed", "returned"]),
            isNull(payouts.reconCheckedAt),
            sql`${payouts.updatedAt} <= ${iso(terminalBefore)}::timestamptz`,
            // Refused at initiate: the offramp answers rejected only once the provider says it holds no such
            // payment, so it never reached the provider. Any other never-initiated payout is still asked about.
            sql`not (${payouts.initiatedAt} is null and ${payouts.state} = 'failed' and coalesce(${payouts.failureReason}, '') like 'initiate_rejected:%')`,
          ),
        )
        .orderBy(sql`coalesce(${payouts.reconTriedAt}, ${payouts.updatedAt})`, asc(payouts.id))
        .limit(limit);
      return rows.map((r) => ({ id: r.id, state: r.state as PayoutState, initiated: r.initiatedAt !== null }));
    },

    async markPayoutReconciled(id, at) {
      await tx.update(payouts).set({ reconCheckedAt: at }).where(and(eq(payouts.id, id), isNull(payouts.reconCheckedAt)));
    },

    async markPayoutTried(id, at) {
      await tx.update(payouts).set({ reconTriedAt: at }).where(and(eq(payouts.id, id), isNull(payouts.reconCheckedAt)));
    },

    async stuck(before) {
      const rows = await tx.execute<{ kind: "stuck_payout" | "stuck_transfer"; id: string; user_id: string; amount: string; since: Date | string }>(sql`
        select 'stuck_payout' as kind, p.id, p.user_id, p.amount_usd::text as amount, p.updated_at as since
        from payouts p
        where p.state not in ('completed', 'failed', 'returned', 'needs_review') and p.updated_at < ${iso(before)}::timestamptz
        union all
        select 'stuck_transfer', t.id, t.user_id, t.amount_usd::text, t.updated_at
        from transfers t
        where t.state not in ('completed', 'failed', 'needs_review') and t.updated_at < ${iso(before)}::timestamptz
        order by 1, 5, 2`);
      return rows.map((r) => ({ kind: r.kind, id: r.id, userId: r.user_id, amount: usd(big(r.amount)), since: new Date(r.since) }));
    },

    async unsupportedDeposits() {
      const rows = await tx.execute<{ id: string; user_id: string; raw_amount: string; token_contract: string }>(sql`
        select id, user_id, raw_amount::text as raw_amount, token_contract from deposits
        where status = 'unsupported' order by created_at, id`);
      return rows.map((r) => ({ id: r.id, userId: r.user_id, rawAmount: big(r.raw_amount), tokenContract: r.token_contract }));
    },

    async observe(o) {
      await fence(o.runId);
      await tx.insert(reconObservations).values({
        runId: o.runId,
        kind: o.kind,
        subjectKey: o.subjectKey,
        direction: o.direction,
        amount: o.amount,
        ledger: o.ledger,
        chain: o.chain,
        inFlight: o.inFlight,
        at: o.at,
      });
    },

    async observation(runId, kind, subjectKey) {
      const [r] = await tx
        .select()
        .from(reconObservations)
        .where(and(eq(reconObservations.runId, runId), eq(reconObservations.kind, kind), eq(reconObservations.subjectKey, subjectKey)));
      if (!r) return null;
      const o: ReconObservation = { ...r };
      return o;
    },

    async openOrUpdateCase(c) {
      await fence(c.runId);
      // The common case (a case seen again) is a plain UPDATE: an INSERT ... ON CONFLICT would evaluate the serial
      // default, and spend a serial, every time. `prev` reads cleared_at as it was before this statement.
      const updated = await tx.execute<{ id: string; serial: string; was_cleared: boolean }>(sql`
        update recon_cases rc
        set last_run_id = ${c.runId}, amount = ${c.amount.toString()}::numeric, ledger = ${s(c.ledger)}::numeric,
            chain = ${s(c.chain)}::numeric, severity = ${c.severity}, cleared_at = null
        from (select id, cleared_at from recon_cases
              where kind = ${c.kind} and subject_key = ${c.subjectKey} and status <> 'resolved' for update) prev
        where rc.id = prev.id
        returning rc.id, rc.serial, prev.cleared_at is not null as was_cleared`);
      let row: { id: string; serial: string; inserted: boolean; was_cleared: boolean } | undefined =
        updated[0] && { ...updated[0], inserted: false };
      if (!row) {
        // None unresolved: insert. ON CONFLICT covers a case opened concurrently since the update above.
        const inserted = await tx.execute<{ id: string; serial: string; inserted: boolean; was_cleared: boolean }>(sql`
          with prev as (
            select cleared_at from recon_cases where kind = ${c.kind} and subject_key = ${c.subjectKey} and status <> 'resolved'
          )
          insert into recon_cases as rc (id, kind, subject_key, user_id, severity, amount, ledger, chain, opened_run_id, last_run_id, opened_at)
          values (${newId()}, ${c.kind}, ${c.subjectKey}, ${c.userId}, ${c.severity}, ${c.amount.toString()}::numeric,
                  ${s(c.ledger)}::numeric, ${s(c.chain)}::numeric, ${c.runId}, ${c.runId}, ${iso(c.at)}::timestamptz)
          on conflict (kind, subject_key) where status <> 'resolved' do update
            set last_run_id = excluded.last_run_id, amount = excluded.amount, ledger = excluded.ledger, chain = excluded.chain,
                severity = excluded.severity, cleared_at = null
          returning rc.id, rc.serial, (rc.xmax = 0) as inserted,
                    coalesce((select cleared_at is not null from prev), false) as was_cleared`);
        row = inserted[0];
      }
      if (!row) throw new Error("recon case upsert returned nothing");
      const detail: Record<string, unknown> = {
        runId: c.runId,
        severity: c.severity,
        amount: c.amount.toString(),
        ledger: s(c.ledger),
        chain: s(c.chain),
        ...(c.detail ?? {}),
      };
      if (row.inserted) {
        await appendEvent(row.id, { at: c.at, actor: RECON_ACTOR, event: "opened", detail });
      } else {
        await appendEvent(row.id, { at: c.at, actor: RECON_ACTOR, event: "seen", detail: row.was_cleared ? { ...detail, recurred: true } : detail });
      }
      return { caseId: row.id, serial: row.serial, opened: row.inserted };
    },

    async markCleared(kind, subjectKey, runId, at) {
      await fence(runId);
      const rows = await tx
        .update(reconCases)
        .set({ clearedAt: at })
        .where(and(eq(reconCases.kind, kind), eq(reconCases.subjectKey, subjectKey), ne(reconCases.status, "resolved"), isNull(reconCases.clearedAt)))
        .returning({ id: reconCases.id });
      const [row] = rows;
      if (!row) return false;
      await appendEvent(row.id, { at, actor: RECON_ACTOR, event: "cleared", detail: { runId } });
      return true;
    },

    async unresolvedSubjects(kind) {
      const rows = await tx
        .select({ subjectKey: reconCases.subjectKey })
        .from(reconCases)
        .where(and(eq(reconCases.kind, kind), ne(reconCases.status, "resolved")))
        .orderBy(asc(reconCases.subjectKey));
      return rows.map((r) => r.subjectKey);
    },

    async escalate(serial, by, note, at) {
      const rows = await tx
        .update(reconCases)
        .set({ status: "escalated", escalatedBy: by, escalatedAt: at })
        .where(and(eq(reconCases.serial, serial), eq(reconCases.status, "open")))
        .returning({ id: reconCases.id });
      const [row] = rows;
      if (!row) return false;
      await appendEvent(row.id, { at, actor: by, event: "escalated", detail: { note } });
      return true;
    },

    async resolve(serial, r) {
      const rows = await tx
        .update(reconCases)
        .set({ status: "resolved", resolvedBy: r.by, resolvedAt: r.at, resolutionNote: r.note, adjustmentId: r.adjustmentId ?? null })
        .where(and(eq(reconCases.serial, serial), ne(reconCases.status, "resolved")))
        .returning({ id: reconCases.id });
      const [row] = rows;
      if (!row) return false;
      await appendEvent(row.id, { at: r.at, actor: r.by, event: "resolved", detail: r.adjustmentId ? { note: r.note, adjustmentId: r.adjustmentId } : { note: r.note } });
      return true;
    },

    async caseBySerial(serial) {
      const [r] = await tx.select().from(reconCases).where(eq(reconCases.serial, serial));
      return r ? toCase(r) : null;
    },

    async caseForUpdate(id) {
      if (!UUID.test(id)) return null;
      const [r] = await tx.select().from(reconCases).where(eq(reconCases.id, id)).for("update");
      return r ? toCase(r) : null;
    },

    async listCases(f) {
      const rows = await tx
        .select()
        .from(reconCases)
        .where(and(f.status ? eq(reconCases.status, f.status) : undefined, f.severity ? eq(reconCases.severity, f.severity) : undefined))
        .orderBy(desc(reconCases.openedAt), desc(reconCases.id));
      return rows.map(toCase);
    },

    async caseEvents(caseId) {
      const rows = await tx
        .select()
        .from(reconCaseEvents)
        .where(eq(reconCaseEvents.caseId, caseId))
        .orderBy(asc(reconCaseEvents.at), asc(reconCaseEvents.id));
      return rows.map((r): ReconCaseEvent => ({ ...r }));
    },

    async appendCaseEvent(caseId, e) {
      if (e.runId === undefined) return appendEvent(caseId, e);
      await fence(e.runId);
      await appendEvent(caseId, { ...e, detail: { ...(e.detail ?? {}), runId: e.runId } });
    },
  };
}

