import type { JournalKind } from "@settle/contracts";
import { userAvailable, userReserved } from "@settle/domain";
import type { StatementEntry, StatementRepo } from "@settle/ports";
import { sql } from "drizzle-orm";
import type { Tx } from "../db.js";

type Row = {
  kind: JournalKind;
  net: string;
  payout_id: string | null;
  transfer_kind: "send" | "withdraw" | null;
  deposit_id: string | null;
  from_person: boolean | null;
  refund_payout_id: string | null;
  refund_amount: string | null;
  left_before: boolean | null;
  later_month: boolean | null;
};

export function createStatementRepo(tx: Tx): StatementRepo {
  return {
    async accountCreatedAt(userId) {
      const [row] = await tx.execute<{ created_at: Date | string }>(sql`select created_at from users where id = ${userId}`);
      return row ? new Date(row.created_at) : null;
    },

    async balanceBefore(userId, before) {
      // Both accounts are credit-normal: the person's money is the negated sum.
      const [row] = await tx.execute<{ sum: string }>(sql`
        select coalesce(-sum(p.amount), 0)::text as sum
        from postings p join journal_entries e on e.id = p.entry_id
        where p.account_key in (${userAvailable(userId)}, ${userReserved(userId)}) and e.created_at < ${before.toISOString()}::timestamptz`);
      return BigInt(row?.sum ?? "0");
    },

    async entries(userId, start, end) {
      // By account first (postings_account_key_idx), then each entry's own deposit (its unique chain, hash and log
      // index), that deposit's cash-out, or the transfer, all by key.
      const rows = await tx.execute<Row>(sql`
        with mine as (
          select p.entry_id, (-sum(p.amount))::text as net
          from postings p
          where p.account_key in (${userAvailable(userId)}, ${userReserved(userId)})
          group by p.entry_id
        )
        select e.kind, mine.net, e.cause ->> 'payoutId' as payout_id, t.kind as transfer_kind,
          d.id as deposit_id, (d.from_settle or d.transfer_id is not null) as from_person,
          d.payout_id as refund_payout_id, po.amount_usd::text as refund_amount,
          -- Whether the cash-out this money is back from had left before the month began (its unique entry keys).
          (d.payout_id is not null and exists (
            select 1 from journal_entries l
            where l.idempotency_key in ('payout:' || d.payout_id::text || ':sent', 'payout:' || d.payout_id::text || ':late_sent',
                'payout:' || d.payout_id::text || ':complete')
              and l.created_at < ${start.toISOString()}::timestamptz)) as left_before,
          -- Whether it was made before the month and left after it: only then is "from a later month" plainly true.
          (d.payout_id is not null and po.created_at < ${start.toISOString()}::timestamptz and exists (
            select 1 from journal_entries l
            where l.idempotency_key in ('payout:' || d.payout_id::text || ':sent', 'payout:' || d.payout_id::text || ':late_sent',
                'payout:' || d.payout_id::text || ':complete')
              and l.created_at >= ${end.toISOString()}::timestamptz)) as later_month
        from mine
        join journal_entries e on e.id = mine.entry_id
        left join deposits d on e.kind = 'deposit' and d.chain = e.cause ->> 'chain' and d.tx_hash = e.cause ->> 'txHash'
          and d.log_index = (e.cause ->> 'logIndex')::integer
        left join payouts po on po.id = d.payout_id
        left join transfers t on t.id = (e.cause ->> 'transferId')::uuid
        where e.created_at >= ${start.toISOString()}::timestamptz and e.created_at < ${end.toISOString()}::timestamptz
        order by e.created_at, e.id`);
      return rows.map(
        (r): StatementEntry => ({
          kind: r.kind,
          net: BigInt(r.net),
          payoutId: r.payout_id,
          transferKind: r.transfer_kind,
          // A deposit entry without its row (only tests post one) is money paid in.
          deposit:
            r.kind !== "deposit"
              ? null
              : {
                  fromPerson: r.from_person === true,
                  refundOf:
                    r.refund_payout_id && r.refund_amount !== null
                      ? { payoutId: r.refund_payout_id, amount: BigInt(r.refund_amount), leftBefore: r.left_before === true, laterMonth: r.later_month === true }
                      : null,
                },
        }),
      );
    },

    async recipients({ topic, month, start, end, limit }) {
      // People whose money an entry of the month changed: a cash-out reserved and released changes nothing.
      const rows = await tx.execute<{ id: string }>(sql`
        with movers as (
          select distinct split_part(p.account_key, ':', 2) as user_id
          from journal_entries e join postings p on p.entry_id = e.id
          where e.created_at >= ${start.toISOString()}::timestamptz and e.created_at < ${end.toISOString()}::timestamptz
            and p.account_key like 'user:%'
          group by e.id, split_part(p.account_key, ':', 2)
          having sum(p.amount) <> 0
        )
        select u.id
        from movers m join users u on u.id::text = m.user_id
        where exists (select 1 from contacts c where c.user_id = u.id and c.kind = 'email')
          and coalesce((select n.statement from notification_prefs n where n.user_id = u.id), true)
          and not exists (select 1 from outbox o where o.topic = ${topic} and o.key = 'statement:' || u.id::text || ':' || ${month}::text)
        order by u.id
        limit ${limit}`);
      return rows.map((r) => r.id);
    },
  };
}
