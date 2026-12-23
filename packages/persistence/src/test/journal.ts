/**
 * Ledger history at a chosen ledger time, for tests about months: the app cannot date a journal entry, so these write
 * as the owner. Each entry is one transaction with its postings, as the ledger requires.
 */
import { newId, usd, type AccountKind, type JournalDraft } from "@settle/contracts";
import { depositEntry, normalSide } from "@settle/domain";
import { randomBytes } from "node:crypto";
import type postgres from "postgres";

const hex = (bytes: number): string => `0x${randomBytes(bytes).toString("hex")}`;

function kindOf(key: string): AccountKind {
  if (key.startsWith("user:")) return key.endsWith(":reserved") ? "user_reserved" : "user_available";
  if (key.startsWith("holder:")) return "holder";
  if (key.startsWith("external:")) return "external";
  return key.replace(":", "_") as AccountKind;
}

/** Posts `d` with `at` as its ledger time. An adjustment gets the approved row the ledger asks of one. */
export async function journalAt(owner: postgres.Sql, at: Date | string, d: JournalDraft): Promise<void> {
  const when = new Date(at).toISOString();
  await owner.begin(async (sql) => {
    const adjustmentId = d.kind === "adjustment" ? d.cause["adjustmentId"] : undefined;
    if (adjustmentId) {
      // What the row proposes is not read by anything here: only its id and that it is approved.
      await sql`insert into adjustments (id, template, spec, amount, reason, proposed_by, proposed_at)
        values (${adjustmentId}, 'fee_wallet_sweep', '{"template":"fee_wallet_sweep","amount":"1"}'::jsonb, 1, 'test', ${newId()}, ${when})`;
      await sql`update adjustments set status = 'approved', decided_by = ${newId()}, decided_at = ${when} where id = ${adjustmentId}`;
    }
    for (const p of d.postings) {
      await sql`insert into ledger_accounts (key, kind, normal_side) values (${p.accountKey}, ${kindOf(p.accountKey)}, ${normalSide(kindOf(p.accountKey))})
        on conflict (key) do nothing`;
    }
    const id = newId();
    await sql`insert into journal_entries (id, kind, idempotency_key, cause, created_at)
      values (${id}, ${d.kind}, ${d.idempotencyKey}, ${sql.json(d.cause)}, ${when})`;
    for (const p of d.postings) await sql`insert into postings (entry_id, account_key, amount) values (${id}, ${p.accountKey}, ${p.amount.toString()})`;
  });
}

/** A deposit and its ledger entry. `fromSettle`: paid from another Settle user's wallet. `payoutId`: a cash-out's money back. */
export async function depositAt(
  owner: postgres.Sql,
  at: Date | string,
  o: { userId: string; amount: bigint; fromSettle?: boolean; payoutId?: string; transferId?: string },
): Promise<void> {
  const txHash = hex(32);
  const entry = depositEntry({ userId: o.userId, provider: "fake", providerAccountId: o.userId, asset: "USDC", chain: "base", txHash, logIndex: 0, amount: usd(o.amount) });
  await journalAt(owner, at, entry);
  await owner`insert into deposits (id, chain, tx_hash, log_index, user_id, to_address, token_contract, asset, raw_amount, amount, status, entry_key, created_at, from_settle, payout_id, transfer_id)
    values (${newId()}, 'base', ${txHash}, 0, ${o.userId}, ${hex(20)}, ${hex(20)}, 'USDC', ${o.amount.toString()}, ${o.amount.toString()}, 'credited', ${entry.idempotencyKey},
      ${new Date(at).toISOString()}, ${o.fromSettle ?? false}, ${o.payoutId ?? null}, ${o.transferId ?? null})`;
}

/** A cash-out to hang payout entries on. Only its id and amount matter to what reads the ledger. */
export async function payoutRow(owner: postgres.Sql, userId: string, amount: bigint): Promise<string> {
  const [bank, quote, id] = [newId(), newId(), newId()];
  await owner`insert into bank_accounts (id, user_id, bank_code, account_number_sealed, account_number_bidx, account_number_last4, account_name)
    values (${bank}, ${userId}, '058', 'v1.test.aaaa.bbbb.cccc', ${randomBytes(32).toString("hex")}, '6789', 'ADA OKONKWO')`;
  await owner`insert into payout_quotes (id, user_id, bank_account_id, amount_usd, fee_bps, fee_usd, provider_rate, effective_rate, ngn_gross_kobo,
      fee_ngn_kobo, ngn_net_kobo, expires_at, provider_expires_at, fee_version, risk_version, limits_version)
    values (${quote}, ${userId}, ${bank}, ${amount.toString()}, 0, 0, '1', '1.00', 1, 0, 1, now(), now(), 1, 1, 1)`;
  await owner`insert into payouts (id, user_id, serial, quote_id, bank_account_id, bank_label, amount_usd, fee_usd, fee_bps, ngn_net_kobo, effective_rate,
      funding_mode, state, fee_version, risk_version, limits_version)
    values (${id}, ${userId}, ${`STL-${id.slice(-4).toUpperCase()}-${String(Math.floor(Math.random() * 9000) + 1000)}`}, ${quote}, ${bank}, 'Bank', ${amount.toString()}, 0, 0, 1, '1.00',
      'deposit_address', 'completed', 1, 1, 1)`;
  return id;
}

/** A send to `recipient`, or a withdrawal to a saved address, to hang transfer entries on. */
export async function transferRow(owner: postgres.Sql, userId: string, kind: "send" | "withdraw", recipient?: string): Promise<string> {
  const [quote, id] = [newId(), newId()];
  const to = hex(20);
  let address: string | null = null;
  if (kind === "withdraw") {
    address = newId();
    await owner`insert into withdraw_addresses (id, user_id, chain, address, state, screened_at) values (${address}, ${userId}, 'base', ${to}, 'pending', now())`;
  }
  await owner`insert into transfer_quotes (id, user_id, kind, recipient_user_id, withdraw_address_id, to_address, amount_usd, buffer_usd, estimate_usd,
      risk_version, limits_version, flags_version, expires_at)
    values (${quote}, ${userId}, ${kind}, ${recipient ?? null}, ${address}, ${to}, 1000000, 0, 0, 1, 1, 1, now())`;
  await owner`insert into transfers (id, user_id, serial, quote_id, kind, recipient_user_id, withdraw_address_id, to_address, amount_usd, buffer_usd, state)
    values (${id}, ${userId}, ${`STL-${id.slice(-4).toUpperCase()}-${String(Math.floor(Math.random() * 9000) + 1000)}`}, ${quote}, ${kind}, ${recipient ?? null}, ${address}, ${to}, 1000000, 0, 'completed')`;
  return id;
}
