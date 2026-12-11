import { usd, type JournalDraft, type Usd } from "@settle/contracts";
import type { AuditCategory, ConsoleAttention, ConsoleJournalLine, ConsoleRepo, ConsoleUserHit, JournalTab, ReconCaseSeverity } from "@settle/ports";
import { and, asc, desc, eq, gt, inArray, isNotNull, ne, sql, type SQL } from "drizzle-orm";
import type { Tx } from "../db.js";
import { adjustments, adminPasskeys, bankAccounts, complianceCases, configVersions, reconCases, recoveryAttempts, sessions, users, verifiedIds, walletAddresses } from "../schema/index.js";
import { toAdjustment } from "./adjustmentRepo.js";
import { toCase } from "./reconRepo.js";
import { UUID } from "./uuid.js";

const iso = (d: Date) => d.toISOString();
const big = (v: string | number | bigint) => BigInt(v);
const date = (v: Date | string) => new Date(v);
const dateOrNull = (v: Date | string | null) => (v === null ? null : new Date(v));

/** `s` as a LIKE prefix pattern, lowercased, its wildcards (and the escape character) taken literally. */
const prefixPattern = (s: string): string => `${s.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** The fixed SQL of each journal tab (literal SQL only: `tab` selects among them). */
const TAB_FILTER: Record<JournalTab, SQL> = {
  deposit: sql`e.kind = 'deposit'`,
  cashout: sql`e.kind in ('payout_reserve', 'payout_release', 'payout_sent', 'payout_late_sent', 'payout_complete')`,
  transfer: sql`e.kind in ('transfer_reserve', 'transfer_release', 'transfer_sent', 'transfer_complete')`,
  // A release after the payout or send failed: the reserve went back to the person.
  refund: sql`((e.kind = 'payout_release' and exists (select 1 from payouts fp where fp.id = (e.cause->>'payoutId')::uuid and fp.state in ('failed', 'returning', 'returned')))
            or (e.kind = 'transfer_release' and exists (select 1 from transfers ft where ft.id = (e.cause->>'transferId')::uuid and ft.state = 'failed')))`,
  // The network cost entries, and any entry with a fee leg (Settle's fee income or a network cost it bore).
  fee: sql`(e.kind = 'network_cost' or exists (select 1 from postings fl where fl.entry_id = e.id and fl.account_key in ('settle:fees', 'settle:network_costs')))`,
  adjustment: sql`e.kind = 'adjustment'`,
};

type JournalSqlRow = {
  id: string;
  at: Date | string;
  kind: JournalDraft["kind"];
  cause: Record<string, string>;
  postings: Array<{ k: string; a: string }> | null;
  serial: string | null;
  username: string | null;
  provider_ref: string | null;
};

const toLine = (r: JournalSqlRow): ConsoleJournalLine => ({
  entryId: r.id,
  at: date(r.at),
  kind: r.kind,
  cause: r.cause,
  postings: (r.postings ?? []).map((p) => ({ accountKey: p.k, amount: big(p.a) })),
  serial: r.serial,
  userName: r.username,
  providerRef: r.provider_ref,
});

/** Entries are ordered and paged at millisecond precision: a cursor travels as a JS Date. */
const entryAt = sql`date_trunc('milliseconds', e.created_at)`;

const serialsOf = async (tx: Tx, table: typeof adjustments | typeof reconCases, ids: string[]): Promise<Map<string, string>> => {
  const unique = [...new Set(ids)].filter((i) => UUID.test(i));
  if (unique.length === 0) return new Map();
  const rows = await tx.select({ id: table.id, serial: table.serial }).from(table).where(inArray(table.id, unique));
  return new Map(rows.map((r) => [r.id, r.serial]));
};

export function createConsoleRepo(tx: Tx): ConsoleRepo {
  async function journalWhere(where: SQL, limit: number): Promise<ConsoleJournalLine[]> {
    const rows = await tx.execute<JournalSqlRow>(sql`
      select e.id, e.created_at as at, e.kind, e.cause,
        (select json_agg(json_build_object('k', p.account_key, 'a', p.amount::text) order by p.id) from postings p where p.entry_id = e.id) as postings,
        coalesce(po.serial, tr.serial, rc.serial, ad.serial) as serial,
        u.username,
        tr.provider_ref
      from journal_entries e
      left join payouts po on po.id = (e.cause->>'payoutId')::uuid
      left join transfers tr on tr.id = (e.cause->>'transferId')::uuid
      left join deposits de on de.entry_key = e.idempotency_key
      left join receipts rc on rc.deposit_id = de.id
      left join adjustments ad on ad.id = (e.cause->>'adjustmentId')::uuid
      left join users u on u.id = coalesce(po.user_id, tr.user_id, de.user_id, ad.user_id)
      where ${where}
      order by ${entryAt} desc, e.id desc
      limit ${limit}`);
    return rows.map(toLine);
  }

  return {
    async overview(since) {
      const s = iso(since);
      const [r] = await tx.execute<{ users_total: number; users_today: number; money_in: string; cashed_out: string; fees: string; asset_conversion: string }>(sql`
        select
          (select count(*)::int from users) as users_total,
          (select count(*)::int from users where created_at >= ${s}::timestamptz) as users_today,
          (select coalesce(sum(d.amount), 0)::text from deposits d join journal_entries de on de.idempotency_key = d.entry_key
            where d.status = 'credited' and not d.from_settle and d.transfer_id is null and d.payout_id is null and de.created_at >= ${s}::timestamptz) as money_in,
          (select coalesce(sum(amount_usd), 0)::text from payouts where state = 'completed' and completed_at >= ${s}::timestamptz) as cashed_out,
          (select coalesce(-sum(p.amount), 0)::text from postings p join journal_entries e on e.id = p.entry_id
            where p.account_key = 'settle:fees' and e.created_at >= ${s}::timestamptz) as fees,
          (select coalesce(-sum(sum), 0)::text from account_balances where account_key = 'settle:asset_conversion') as asset_conversion`);
      if (!r) throw new Error("overview returned no row");
      return {
        usersTotal: r.users_total,
        usersToday: r.users_today,
        moneyIn: usd(big(r.money_in)),
        cashedOut: usd(big(r.cashed_out)),
        fees: usd(big(r.fees)),
        assetConversion: usd(big(r.asset_conversion)),
      };
    },

    async reconSummary() {
      const rows = await tx.execute<{ severity: ReconCaseSeverity; n: number; oldest: Date | string | null }>(sql`
        select severity, count(*)::int as n, min(opened_at) as oldest from recon_cases where status <> 'resolved' group by severity`);
      const out: Record<ReconCaseSeverity, { count: number; oldest: Date | null }> = {
        critical: { count: 0, oldest: null },
        warn: { count: 0, oldest: null },
        info: { count: 0, oldest: null },
      };
      for (const r of rows) out[r.severity] = { count: r.n, oldest: dateOrNull(r.oldest) };
      return out;
    },

    async attention(stuckBefore, limit) {
      const rows = await tx.execute<{ kind: ConsoleAttention["kind"]; ref: string; username: string | null; amount: string | null; since: Date | string }>(sql`
        (select 'stuck_payout' as kind, p.serial as ref, u.username, p.amount_usd::text as amount, p.updated_at as since
          from payouts p join users u on u.id = p.user_id
          where p.state not in ('completed', 'failed', 'returned', 'needs_review', 'returning') and p.updated_at < ${iso(stuckBefore)}::timestamptz
          order by p.updated_at, p.id limit ${limit})
        union all
        (select 'failed_refund_pending', p.serial, u.username, p.amount_usd::text, p.updated_at
          from payouts p join users u on u.id = p.user_id
          where p.state = 'returning' order by p.updated_at, p.id limit ${limit})
        union all
        (select 'dead_letter', o.topic || ' ' || o.id::text, null, null, o.created_at
          from outbox o where o.status = 'dead' order by o.created_at, o.id limit ${limit})
        union all
        (select 'adjustment_waiting', a.serial, u.username, a.amount::text, a.proposed_at
          from adjustments a left join users u on u.id = a.user_id
          where a.status = 'proposed' order by a.proposed_at, a.id limit ${limit})`);
      return rows
        .map((r): ConsoleAttention => ({ kind: r.kind, ref: r.ref, userName: r.username, amount: r.amount === null ? null : usd(big(r.amount)), since: date(r.since) }))
        .sort((a, b) => a.since.getTime() - b.since.getTime());
    },

    async usersByPrefix(prefix, limit) {
      if (prefix === "") return [];
      const p = prefixPattern(prefix);
      const rows = await tx
        .select({ id: users.id, username: users.username, displayName: users.displayName, frozenAt: users.frozenAt })
        .from(users)
        .where(sql`lower(${users.username}) like ${p} or lower(${users.displayName}) like ${p}`)
        .orderBy(asc(users.username))
        .limit(limit);
      return rows.map((r): ConsoleUserHit => ({ id: r.id, username: r.username, displayName: r.displayName, frozen: r.frozenAt !== null }));
    },

    async userByContact(contact) {
      const rows = await tx.execute<{ id: string; username: string; display_name: string; frozen: boolean }>(sql`
        select u.id, u.username, u.display_name, u.frozen_at is not null as frozen
        from contacts c join users u on u.id = c.user_id
        where c.kind = ${contact.kind} and c.value = ${contact.value}`);
      const r = rows[0];
      return r ? { id: r.id, username: r.username, displayName: r.display_name, frozen: r.frozen } : null;
    },

    async findBySerialOrRef(q, limit) {
      const upper = q.toUpperCase();
      const lower = q.toLowerCase();
      const byId = UUID.test(q) ? sql`or p.id = ${lower}::uuid` : sql``;
      const receipts = await tx.execute<{ serial: string; username: string; amount: string; at: Date | string }>(sql`
        select r.serial, u.username, r.amount::text as amount, r.created_at as at
        from receipts r join users u on u.id = r.user_id
        where r.serial in (${q}, ${upper}) order by r.created_at desc limit ${limit}`);
      const payouts = await tx.execute<{ id: string; serial: string; username: string; amount: string; state: string; at: Date | string }>(sql`
        select p.id, p.serial, u.username, p.amount_usd::text as amount, p.state, p.created_at as at
        from payouts p join users u on u.id = p.user_id
        where p.serial in (${q}, ${upper}) ${byId}
        order by p.created_at desc limit ${limit}`);
      const transfers = await tx.execute<{ id: string; serial: string; username: string; amount: string; state: string; provider_ref: string | null; at: Date | string }>(sql`
        select t.id, t.serial, u.username, t.amount_usd::text as amount, t.state, t.provider_ref, t.created_at as at
        from transfers t join users u on u.id = t.user_id
        where t.serial in (${q}, ${upper}) or t.provider_ref = ${q}
        order by t.created_at desc limit ${limit}`);
      const deposits = await tx.execute<{ id: string; chain: string; tx_hash: string; username: string; amount: string | null; status: string; at: Date | string }>(sql`
        select d.id, d.chain, d.tx_hash, u.username, d.amount::text as amount, d.status, d.created_at as at
        from deposits d join users u on u.id = d.user_id
        where d.tx_hash in (${q}, ${lower}) order by d.created_at desc, d.log_index limit ${limit}`);
      return {
        receipts: receipts.map((r) => ({ serial: r.serial, userName: r.username, amount: usd(big(r.amount)), at: date(r.at) })),
        payouts: payouts.map((r) => ({ id: r.id, serial: r.serial, userName: r.username, amount: usd(big(r.amount)), state: r.state as never, at: date(r.at) })),
        transfers: transfers.map((r) => ({ id: r.id, serial: r.serial, userName: r.username, amount: usd(big(r.amount)), state: r.state as never, providerRef: r.provider_ref, at: date(r.at) })),
        deposits: deposits.map((r) => ({
          id: r.id,
          chain: r.chain as never,
          txHash: r.tx_hash,
          userName: r.username,
          amount: r.amount === null ? null : usd(big(r.amount)),
          status: r.status as never,
          at: date(r.at),
        })),
      };
    },

    async listUsers(f) {
      const conds: SQL[] = [];
      if (f.q) {
        const p = prefixPattern(f.q);
        conds.push(sql`(lower(u.username) like ${p} or lower(u.display_name) like ${p})`);
      }
      if (f.status === "frozen") conds.push(sql`u.frozen_at is not null`);
      if (f.status === "active") conds.push(sql`u.frozen_at is null`);
      if (f.before) conds.push(sql`(date_trunc('milliseconds', u.created_at), u.id) < (${iso(f.before.at)}::timestamptz, ${f.before.id}::uuid)`);
      const where = conds.length > 0 ? sql.join(conds, sql` and `) : sql`true`;
      const rows = await tx.execute<{ id: string; username: string; display_name: string; tier: number; frozen: boolean; created_at: Date | string; balance: string }>(sql`
        select u.id, u.username, u.display_name, u.tier, u.frozen_at is not null as frozen, u.created_at,
          (-(coalesce(av.sum, 0) + coalesce(rs.sum, 0)))::text as balance
        from users u
        left join account_balances av on av.account_key = 'user:' || u.id::text || ':available'
        left join account_balances rs on rs.account_key = 'user:' || u.id::text || ':reserved'
        where ${where}
        order by date_trunc('milliseconds', u.created_at) desc, u.id desc
        limit ${f.limit}`);
      return rows.map((r) => ({ id: r.id, username: r.username, displayName: r.display_name, tier: r.tier, frozen: r.frozen, balance: usd(big(r.balance)), createdAt: date(r.created_at) }));
    },

    async userByUsername(username) {
      const [r] = await tx.select().from(users).where(eq(users.username, username.trim().toLowerCase()));
      if (!r) return null;
      return { id: r.id, username: r.username, displayName: r.displayName, tier: r.tier, walletStatus: r.walletStatus, createdAt: r.createdAt, frozenAt: r.frozenAt, moneyOutLockedUntil: r.moneyOutLockedUntil };
    },

    async userBalance(userId) {
      const av = `user:${userId}:available`;
      const rs = `user:${userId}:reserved`;
      // Credit-normal accounts: a credit (a negative posting) raises the balance, so each figure is minus the sum.
      const [r] = await tx.execute<Record<string, string>>(sql`
        select
          coalesce(-sum(p.amount) filter (where p.account_key = ${av}), 0)::text as available,
          coalesce(-sum(p.amount) filter (where p.account_key = ${rs}), 0)::text as reserved,
          coalesce(-sum(p.amount) filter (where e.kind = 'deposit' and not coalesce(d.from_settle or d.transfer_id is not null or d.payout_id is not null, false)), 0)::text as received,
          coalesce(-sum(p.amount) filter (where e.kind = 'deposit' and coalesce(d.from_settle or d.transfer_id is not null, false)), 0)::text as transfers_in,
          coalesce(-sum(p.amount) filter (where e.kind = 'deposit' and d.payout_id is not null and not d.from_settle and d.transfer_id is null), 0)::text as refunds,
          coalesce(-sum(p.amount) filter (where e.kind = 'transfer_sent'), 0)::text as transfers_out,
          coalesce(-sum(p.amount) filter (where e.kind = 'transfer_complete'), 0)::text as fees,
          coalesce(-sum(p.amount) filter (where e.kind in ('payout_sent', 'payout_complete', 'payout_late_sent')), 0)::text as cash_outs,
          coalesce(-sum(p.amount) filter (where e.kind in ('adjustment', 'opening_balance')), 0)::text as adjustments
        from postings p
        join journal_entries e on e.id = p.entry_id
        left join deposits d on e.kind = 'deposit' and d.entry_key = e.idempotency_key
        where p.account_key in (${av}, ${rs})`);
      const v = (k: string): Usd => usd(big(r?.[k] ?? "0"));
      return {
        available: v("available"),
        reserved: v("reserved"),
        received: v("received"),
        transfersIn: v("transfers_in"),
        transfersOut: v("transfers_out"),
        cashOuts: v("cash_outs"),
        fees: v("fees"),
        refunds: v("refunds"),
        adjustments: v("adjustments"),
      };
    },

    async journal(f) {
      const conds: SQL[] = [];
      if (f.tab) conds.push(TAB_FILTER[f.tab]);
      if (f.from) conds.push(sql`e.created_at >= ${iso(f.from)}::timestamptz`);
      if (f.to) conds.push(sql`e.created_at < ${iso(f.to)}::timestamptz`);
      if (f.userId) {
        conds.push(sql`exists (select 1 from postings up where up.entry_id = e.id and up.account_key in (${`user:${f.userId}:available`}, ${`user:${f.userId}:reserved`}))`);
      }
      if (f.before) conds.push(sql`(${entryAt}, e.id) < (${iso(f.before.at)}::timestamptz, ${f.before.id}::uuid)`);
      return journalWhere(conds.length > 0 ? sql.join(conds, sql` and `) : sql`true`, f.limit);
    },

    async journalEntry(entryId) {
      if (!UUID.test(entryId)) return null;
      const [line] = await journalWhere(sql`e.id = ${entryId}::uuid`, 1);
      return line ?? null;
    },

    async entryTimeline(entryId) {
      if (!UUID.test(entryId)) return [];
      // Event payloads carry only their type (`t`) here: never a figure a person did not need.
      const rows = await tx.execute<{ at: Date | string; label: string; detail: string }>(sql`
        with e as (select * from journal_entries where id = ${entryId}::uuid)
        select pe.at, coalesce(pe.from_state || ' → ', '') || pe.to_state as label, coalesce(pe.event->>'t', '') as detail
          from payout_events pe, e where pe.payout_id = (e.cause->>'payoutId')::uuid
        union all
        select te.at, coalesce(te.from_state || ' → ', '') || te.to_state, coalesce(te.event->>'t', '')
          from transfer_events te, e where te.transfer_id = (e.cause->>'transferId')::uuid
        union all
        select d.created_at, 'received on chain', d.chain || ' ' || d.tx_hash
          from deposits d, e where d.entry_key = e.idempotency_key
        union all
        select r.created_at, 'receipt issued', r.serial
          from receipts r join deposits d on d.id = r.deposit_id, e where d.entry_key = e.idempotency_key
        union all
        select a.proposed_at, 'adjustment proposed', a.serial
          from adjustments a, e where a.id = (e.cause->>'adjustmentId')::uuid
        union all
        select a.decided_at, 'adjustment ' || a.status, a.serial
          from adjustments a, e where a.id = (e.cause->>'adjustmentId')::uuid and a.decided_at is not null
        order by 1, 2`);
      return rows.map((r) => ({ at: date(r.at), label: r.label, detail: r.detail }));
    },

    async bankAccounts(userId) {
      return tx
        .select({ id: bankAccounts.id, bankCode: bankAccounts.bankCode, accountName: bankAccounts.accountName, last4: bankAccounts.accountNumberLast4, verified: bankAccounts.verified })
        .from(bankAccounts)
        .where(eq(bankAccounts.userId, userId))
        .orderBy(asc(bankAccounts.createdAt), asc(bankAccounts.id));
    },

    async walletAddresses(userId) {
      return tx
        .select({ chain: walletAddresses.chain, address: walletAddresses.address })
        .from(walletAddresses)
        .where(eq(walletAddresses.userId, userId))
        .orderBy(asc(walletAddresses.chain), asc(walletAddresses.address));
    },

    async userSessions(userId, limit) {
      return tx
        .select({ userAgent: sessions.userAgent, createdAt: sessions.createdAt, expiresAt: sessions.expiresAt, revokedAt: sessions.revokedAt })
        .from(sessions)
        .where(eq(sessions.userId, userId))
        .orderBy(desc(sessions.createdAt), desc(sessions.id))
        .limit(limit);
    },

    async rateCounts(buckets, since) {
      if (buckets.length === 0) return {};
      const rows = await tx.execute<{ bucket: string; n: number }>(sql`
        select bucket, count(*)::int as n from rate_events
        where bucket in (${sql.join(
          buckets.map((b) => sql`${b}`),
          sql`, `,
        )}) and at > ${iso(since)}::timestamptz and refunded_at is null
        group by bucket`);
      return Object.fromEntries(rows.map((r) => [r.bucket, r.n]));
    },

    async verifiedIds(userId) {
      const rows = await tx.select({ kind: verifiedIds.kind }).from(verifiedIds).where(eq(verifiedIds.userId, userId));
      return { nin: rows.some((r) => r.kind === "nin"), bvn: rows.some((r) => r.kind === "bvn") };
    },

    async openReconCasesOf(userId) {
      const rows = await tx
        .select()
        .from(reconCases)
        .where(and(eq(reconCases.userId, userId), ne(reconCases.status, "resolved")))
        .orderBy(desc(reconCases.openedAt), desc(reconCases.id));
      return rows.map((r) => ({ ...r }));
    },

    async reconCases(f) {
      const rows = await tx
        .select()
        .from(reconCases)
        .where(
          and(
            f.status ? eq(reconCases.status, f.status) : undefined,
            f.severity ? eq(reconCases.severity, f.severity) : undefined,
            f.before ? sql`(date_trunc('milliseconds', ${reconCases.openedAt}), ${reconCases.id}) < (${iso(f.before.at)}::timestamptz, ${f.before.id}::uuid)` : undefined,
          ),
        )
        .orderBy(sql`date_trunc('milliseconds', ${reconCases.openedAt}) desc`, desc(reconCases.id))
        .limit(f.limit);
      return rows.map(toCase);
    },

    async adjustments(f) {
      const rows = await tx
        .select()
        .from(adjustments)
        .where(
          and(
            f.status ? eq(adjustments.status, f.status) : undefined,
            f.before ? sql`(date_trunc('milliseconds', ${adjustments.proposedAt}), ${adjustments.id}) < (${iso(f.before.at)}::timestamptz, ${f.before.id}::uuid)` : undefined,
          ),
        )
        .orderBy(sql`date_trunc('milliseconds', ${adjustments.proposedAt}) desc`, desc(adjustments.id))
        .limit(f.limit);
      return rows.map(toAdjustment);
    },

    async adjustmentsById(ids) {
      const unique = [...new Set(ids)].filter((i) => UUID.test(i));
      if (unique.length === 0) return new Map();
      const rows = await tx.select().from(adjustments).where(inArray(adjustments.id, unique));
      return new Map(rows.map((r) => [r.id, toAdjustment(r)]));
    },

    async complianceCases(f) {
      const rows = await tx
        .select()
        .from(complianceCases)
        .where(
          and(
            f.status ? eq(complianceCases.status, f.status) : undefined,
            f.userId ? eq(complianceCases.userId, f.userId) : undefined,
            f.after ? sql`(date_trunc('milliseconds', ${complianceCases.openedAt}), ${complianceCases.id}) > (${iso(f.after.at)}::timestamptz, ${f.after.id}::uuid)` : undefined,
          ),
        )
        .orderBy(sql`date_trunc('milliseconds', ${complianceCases.openedAt})`, asc(complianceCases.id))
        .limit(f.limit);
      return rows.map((r) => ({ ...r }));
    },

    async recoveryCodeBuckets(userId, at) {
      const rows = await tx
        .select({ id: recoveryAttempts.id })
        .from(recoveryAttempts)
        .where(and(eq(recoveryAttempts.userId, userId), gt(recoveryAttempts.expiresAt, at)))
        .orderBy(asc(recoveryAttempts.createdAt), asc(recoveryAttempts.id));
      return rows.map((r) => `recovery:code:${r.id}`);
    },

    async complianceCase(id) {
      if (!UUID.test(id)) return null;
      const [r] = await tx.select().from(complianceCases).where(eq(complianceCases.id, id));
      return r ? { ...r } : null;
    },

    async userNames(ids) {
      const unique = [...new Set(ids)].filter((i) => UUID.test(i));
      if (unique.length === 0) return new Map();
      const rows = await tx.select({ id: users.id, username: users.username }).from(users).where(inArray(users.id, unique));
      return new Map(rows.map((r) => [r.id, r.username]));
    },

    adjustmentSerials: (ids) => serialsOf(tx, adjustments, ids),
    reconCaseSerials: (ids) => serialsOf(tx, reconCases, ids),

    async suspensePutBy(holderKey) {
      const [r] = await tx.execute<{ held: string }>(sql`
        select coalesce(sum(case when a.template = 'holder_surplus' then a.amount else -a.amount end), 0)::text as held
        from adjustments a left join recon_cases c on c.id = a.recon_case_id
        where a.status = 'approved'
          and ((a.template = 'holder_surplus' and (a.spec ->> 'holderKey' = ${holderKey} or c.subject_key = ${holderKey})) or (a.template = 'suspense_to_user' and c.subject_key = ${holderKey}))
          and not exists (select 1 from adjustments r where r.reverses_id = a.id and r.status = 'approved')`);
      return BigInt(r?.held ?? "0");
    },

    async audit(f) {
      const conds: SQL[] = [];
      if (f.q) {
        const p = prefixPattern(f.q);
        conds.push(sql`(lower(a.action) like ${p} or lower(a.subject_id) like ${p} or lower(coalesce(a.target, '')) like ${p})`);
      }
      // The ops CLI's rows: no console admin, and not an expiry's (the system's).
      if (f.by === "cli") conds.push(sql`a.admin_id is null and a.actor <> 'system'`);
      else if (f.by !== undefined) {
        if (!UUID.test(f.by)) return [];
        conds.push(sql`a.admin_id = ${f.by}::uuid`);
      }
      if (f.category) conds.push(sql`a.category = ${f.category}`);
      if (f.before) conds.push(sql`(date_trunc('milliseconds', a.at), a.id) < (${iso(f.before.at)}::timestamptz, ${f.before.id}::uuid)`);
      const where = conds.length > 0 ? sql.join(conds, sql` and `) : sql`true`;
      const rows = await tx.execute<{
        id: string;
        at: Date | string;
        actor: string;
        action: string;
        subject_id: string;
        note: string | null;
        admin_id: string | null;
        admin_name: string | null;
        admin_role: string | null;
        category: AuditCategory | null;
        target: string | null;
        before: string | null;
        after: string | null;
        request_id: string | null;
        auth: string | null;
      }>(sql`
        select a.id, a.at, a.actor, a.action, a.subject_id, a.note, a.admin_id, ad.name as admin_name, ad.role as admin_role,
          a.category, a.target, a.before, a.after, a.request_id, a.auth
        from ops_audit a left join admins ad on ad.id = a.admin_id
        where ${where}
        order by date_trunc('milliseconds', a.at) desc, a.id desc
        limit ${f.limit}`);
      return rows.map((r) => ({
        id: r.id,
        at: date(r.at),
        actor: r.actor,
        action: r.action,
        subjectId: r.subject_id,
        note: r.note,
        admin: r.admin_id !== null && r.admin_name !== null ? { id: r.admin_id, name: r.admin_name, role: r.admin_role as never } : null,
        category: r.category,
        target: r.target,
        before: r.before,
        after: r.after,
        requestId: r.request_id,
        auth: r.auth,
      }));
    },

    async configVersions(kind) {
      return tx
        .select({ version: configVersions.version, effectiveFrom: configVersions.effectiveFrom, actor: configVersions.actor, reason: configVersions.reason, createdAt: configVersions.createdAt })
        .from(configVersions)
        .where(eq(configVersions.kind, kind))
        .orderBy(asc(configVersions.version));
    },

    async adminLastSeen() {
      const rows = await tx
        .select({ adminId: adminPasskeys.adminId, at: sql<Date | string>`max(${adminPasskeys.lastUsedAt})` })
        .from(adminPasskeys)
        .where(isNotNull(adminPasskeys.lastUsedAt))
        .groupBy(adminPasskeys.adminId);
      return new Map(rows.map((r) => [r.adminId, date(r.at)]));
    },
  };
}
