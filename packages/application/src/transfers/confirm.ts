import { newId, ok, parseUsd, usd, type Outcome, type TransferState } from "@settle/contracts";
import { checkLimits, newSerial, transferReserveEntry, userAvailable, userReserved, type SerialRandom } from "@settle/domain";
import type { CashoutProfile, Repos, StepUpKey, TransferQuoteRecord, TransferRecord } from "@settle/ports";
import { consumeStepUp, verifyStepUpCode } from "../identity/stepUp.js";
import { isId } from "../links/links.js";
import { moneyOutToday } from "../payouts/options.js";
import { refuse } from "../payouts/refusal.js";
import { perTxOf, sendLimitRefusal, type SendDeps } from "./quote.js";

export type ConfirmTransferDeps = SendDeps & { pepper: string; random: SerialRandom };
export type ConfirmedTransfer = { transferId: string; serial: string; state: TransferState };

/** The worker topic that makes the one, never-retried `WalletProvider.transfer` call (P4 D4). */
export const TRANSFER_SEND = "transfer.send";

const QUOTE_NOT_FOUND = "That quote was not found.";
const SERIAL_TRIES = 5;

/** A refusal raised inside the transaction, so everything it wrote rolls back. */
class Refused extends Error {
  constructor(readonly outcome: Outcome<never>) {
    super("refused");
  }
}

const confirmed = (x: TransferRecord): ConfirmedTransfer => ({ transferId: x.id, serial: x.serial, state: x.state });

type Quote = TransferQuoteRecord & { usedAt: Date | null };

/**
 * Everything that does not need the code: the quote is the user's (another user's id is simply not found),
 * unused and unexpired; sends are not paused; the account is not locked; the sender's wallet is ready.
 */
async function gates(r: Repos, userId: string, quoteId: string, profile: CashoutProfile, now: Date): Promise<Outcome<never> | { quote: Quote }> {
  const quote = await r.transfers.getQuote(userId, quoteId);
  if (!quote) return refuse("NOT_FOUND", QUOTE_NOT_FOUND);
  if (quote.usedAt || quote.expiresAt.getTime() <= now.getTime()) {
    return refuse("QUOTE_EXPIRED", "That quote has expired. Get a new one to see today's network cost.");
  }
  // TODO(Task 8): a withdrawal re-screens its address before the reserve. Until that exists, fail closed.
  if (quote.kind !== "send") return refuse("WITHDRAWALS_OFF", "Sending to a crypto wallet is not available yet. Your balance is unchanged.");
  const flags = (await r.config.effective("feature_flags", now)).value;
  if (flags.sendsPaused) return refuse("SENDS_PAUSED", "Sending is paused right now. Your balance is unchanged.");
  const lockedUntil = profile.moneyOutLockedUntil;
  if (lockedUntil && lockedUntil.getTime() > now.getTime()) {
    return refuse("MONEY_OUT_LOCKED", `Sending is on hold for your account until ${lockedUntil.toISOString()}.`, { unlockAt: lockedUntil.toISOString() });
  }
  if (profile.walletStatus !== "ready") return refuse("WALLET_NOT_READY", "Your wallet is still being set up.");
  return { quote };
}

const isRefusal = (g: Awaited<ReturnType<typeof gates>>): g is Outcome<never> => "kind" in g;

/**
 * Confirms a send quote: the moment money is set aside. Modelled on `confirmCashout` and sharing its
 * per-user mutex (the users row `FOR UPDATE`), so a send and a cash-out confirmed together are serialised
 * and can never overspend. In one transaction, under that lock: consume the step-up code (bound to this
 * quote's kind and id), check limits (the quote's limits version; today's payouts + transfers) and that
 * available covers `amount + buffer`, insert the transfer, post the reserve, mark the quote used and enqueue
 * `transfer.send`. Any refusal or failure leaves none of it. A quote that already has a transfer returns it.
 */
export async function confirmTransfer(deps: ConfirmTransferDeps, userId: string, i: { quoteId: string; code: string }): Promise<Outcome<ConfirmedTransfer>> {
  if (!isId(i.quoteId)) return refuse("NOT_FOUND", QUOTE_NOT_FOUND);
  const now = deps.clock.now();

  // Pre-flight, without the lock: refuse before the code is tried (and an attempt spent), and answer a
  // repeat confirm without needing a code that is already used. Re-checked under the lock below.
  const pre = await deps.uow.run(async (r): Promise<Outcome<ConfirmedTransfer> | { quote: Quote }> => {
    const profile = await r.accounts.getCashoutProfile(userId);
    if (!profile) return refuse("NOT_FOUND", QUOTE_NOT_FOUND);
    const existing = await r.transfers.findByQuote(userId, i.quoteId);
    if (existing) return ok(confirmed(existing));
    return gates(r, userId, i.quoteId, profile, now);
  });
  if ("kind" in pre) return pre;

  // The code is bound to what it authorises: this quote's kind and id. A code for any other subject fails.
  const key: StepUpKey = { userId, purpose: pre.quote.kind, subjectId: pre.quote.id };
  const proof = await verifyStepUpCode(deps, { ...key, code: i.code });
  if (proof.kind !== "ok") {
    // A double tap whose twin committed first has used the code: the answer is the twin's transfer.
    const existing = await deps.uow.run((r) => r.transfers.findByQuote(userId, i.quoteId));
    return existing ? ok(confirmed(existing)) : proof;
  }

  try {
    return await deps.uow.run(async (r): Promise<Outcome<ConfirmedTransfer>> => {
      // The per-user money-out mutex, shared with cash-out confirm. Everything below reads after it.
      const profile = await r.accounts.lockCashoutProfile(userId);
      if (!profile) throw new Refused(refuse("NOT_FOUND", QUOTE_NOT_FOUND));
      const at = deps.clock.now();
      const existing = await r.transfers.findByQuote(userId, i.quoteId);
      if (existing) return ok(confirmed(existing));
      const g = await gates(r, userId, i.quoteId, profile, at);
      if (isRefusal(g)) throw new Refused(g);
      const { quote } = g;

      const consumed = await consumeStepUp(r, proof.value, key, at);
      if (consumed.kind !== "ok") throw new Refused(consumed);

      // The limits the person was quoted under, not today's.
      const limits = (await r.config.atVersion("limit_tiers", quote.limitsVersion)).value;
      const risk = (await r.config.atVersion("risk_settings", quote.riskVersion)).value;
      const minUsd = parseUsd(risk.minSendUsd);
      const available = await r.ledger.balance(userAvailable(userId));
      const check = checkLimits({
        amount: quote.amountUsd,
        tier: profile.tier,
        limits,
        usedToday: await moneyOutToday(r, userId, at),
        // The reserve is amount + buffer: the balance check is against what is left after the buffer.
        available: usd(available - quote.bufferUsd),
        minUsd,
      });
      if (!check.ok) throw new Refused(sendLimitRefusal(check, minUsd, perTxOf(limits, profile.tier)));

      const transferId = newId();
      let serial: string | null = null;
      for (let n = 0; n < SERIAL_TRIES && serial === null; n++) {
        const candidate = newSerial(deps.random);
        const inserted = await r.transfers.insert({
          id: transferId,
          userId,
          serial: candidate,
          quoteId: quote.id,
          kind: quote.kind,
          recipientUserId: quote.recipientUserId,
          withdrawAddressId: quote.withdrawAddressId,
          toAddress: quote.toAddress,
          amountUsd: quote.amountUsd,
          bufferUsd: quote.bufferUsd,
          linkId: quote.linkId,
          note: quote.note,
          createdAt: at,
        });
        if (inserted) serial = candidate;
      }
      if (serial === null) throw new Error(`no free transfer serial after ${SERIAL_TRIES} tries`);

      await r.ledger.ensureAccount(userReserved(userId), "user_reserved");
      await r.ledger.post(transferReserveEntry({ transferId, userId, amount: quote.amountUsd, buffer: quote.bufferUsd }));
      // Defense in depth behind the user lock: the reserve must never take available below zero.
      if ((await r.ledger.balance(userAvailable(userId))) < 0n) throw new Error(`transfer ${transferId} would overspend available`);
      if (!(await r.transfers.markQuoteUsed(quote.id, at))) throw new Error(`transfer quote ${quote.id} was used under the user lock`);
      await r.outbox.enqueue({ topic: TRANSFER_SEND, key: transferId, payload: { transferId }, availableAt: at });
      return ok({ transferId, serial, state: "reserved" });
    });
  } catch (e) {
    if (e instanceof Refused) return e.outcome;
    throw e;
  }
}
