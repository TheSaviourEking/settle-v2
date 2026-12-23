import { newId, ok, parseUsd, usd, type FeatureFlags, type Outcome, type TransferState } from "@settle/contracts";
import { checkLimits, newSerial, transferReserveEntry, userAvailable, userReserved, type SerialRandom } from "@settle/domain";
import type { CashoutProfile, NewTransfer, Repos, ScreeningProvider, StepUpKey, TransferKind, TransferQuoteRecord, TransferRecord } from "@settle/ports";
import { missingIdsFor, moneyOutRefusal, noteLimitIfReached, noteLimitReached, verifyHint } from "../compliance/limits.js";
import { consumeStepUp, verifyStepUpCode } from "../identity/stepUp.js";
import { isId } from "../links/links.js";
import { moneyOutToday } from "../payouts/options.js";
import { refuse } from "../payouts/refusal.js";
import { perTxOf, sendLimitRefusal, type SendDeps } from "./quote.js";
import { screenRefusal, usableAddress, withdrawalsAllowed } from "./withdrawAddresses.js";
import { notePushLimitNear } from "../notify/pushLimit.js";

/** `screening` re-checks a withdrawal's address at every confirm (P4 D10). */
export type ConfirmTransferDeps = SendDeps & { pepper: string; random: SerialRandom; screening: ScreeningProvider };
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

const LINK_INDEX = "transfers_link_in_flight_idx";

/** Whether `e` (or anything it wraps) is the database refusing a second live transfer for one request. */
function isLinkTaken(e: unknown): boolean {
  for (let x: unknown = e, depth = 0; x && depth < 5; x = (x as { cause?: unknown }).cause, depth++) {
    const o = x as { constraint_name?: unknown; message?: unknown };
    if (o.constraint_name === LINK_INDEX || (typeof o.message === "string" && o.message.includes(LINK_INDEX))) return true;
  }
  return false;
}

/**
 * `transfers.insert`, with the request backstop (migration 0025) mapped to the same refusal as the gate's check:
 * a violation can only mean the request was taken, so it is REQUEST_NOT_FOUND and never an error. The refusal
 * rolls the transaction back (the failed statement has aborted it anyway).
 */
async function insertOrTaken(r: Repos, t: NewTransfer): Promise<boolean> {
  try {
    return await r.transfers.insert(t);
  } catch (e) {
    if (isLinkTaken(e)) throw new Refused(refuse("REQUEST_NOT_FOUND", "That request was not found, or is no longer open. Your balance is unchanged."));
    throw e;
  }
}

const confirmed = (x: TransferRecord): ConfirmedTransfer => ({ transferId: x.id, serial: x.serial, state: x.state });

type Quote = TransferQuoteRecord & { usedAt: Date | null };

/**
 * Everything that does not need the code: the quote is the user's (another user's id is simply not found),
 * unused and unexpired; sends are not paused; the account is neither frozen nor locked (D9); the sender's wallet is ready. A
 * withdrawal also needs withdrawals on, Tier 2, and its saved address still the user's, active, past its
 * cooling-off and not a Settle wallet; `lock` holds that address row (under the user lock) so a concurrent
 * remove waits for this confirm or is seen by it.
 */
async function gates(
  r: Repos,
  userId: string,
  quoteId: string,
  kind: TransferKind | undefined,
  profile: CashoutProfile,
  now: Date,
  lock = false,
): Promise<Outcome<never> | { quote: Quote; flags: FeatureFlags }> {
  const quote = await r.transfers.getQuote(userId, quoteId);
  // A route confirms only its own kind: a withdraw quote is not found through /sends, nor a send through /withdrawals.
  if (!quote || (kind !== undefined && quote.kind !== kind)) return refuse("NOT_FOUND", QUOTE_NOT_FOUND);
  if (quote.usedAt || quote.expiresAt.getTime() <= now.getTime()) {
    return refuse("QUOTE_EXPIRED", "That quote has expired. Get a new one to see today's network cost.");
  }
  const flags = (await r.config.effective("feature_flags", now)).value;
  if (flags.sendsPaused) return refuse("SENDS_PAUSED", "Sending is paused right now. Your balance is unchanged.");
  // A request the quote pays must still be open and unexpired: it may have been paid or closed since the quote.
  if (quote.kind === "send" && quote.linkId !== null && quote.recipientUserId !== null) {
    // Under the user lock (`lock`) the link row is held too, so two confirms for one request, by anyone, run one
    // at a time: the second sees the first's transfer. A transfer that has not failed means the request is taken.
    const link = lock ? await r.links.getLinkForUpdate(quote.recipientUserId, quote.linkId) : await r.links.getLink(quote.recipientUserId, quote.linkId);
    const live = link && link.status === "open" && (link.expiresAt === null || link.expiresAt.getTime() > now.getTime()) && !(await r.transfers.linkInFlight(quote.linkId));
    if (!live) return refuse("REQUEST_NOT_FOUND", "That request was not found, or is no longer open. Your balance is unchanged.");
  }
  // A frozen or locked account hears that first, whatever its tier (D9).
  const blocked = moneyOutRefusal(profile, now, "Sending is");
  if (blocked) return blocked;
  if (quote.kind === "withdraw") {
    const allowed = withdrawalsAllowed(flags, profile, (await r.config.effective("limit_tiers", now)).value);
    if (allowed) return allowed;
    const address = await usableAddress(r, userId, quote.withdrawAddressId ?? "", now, lock);
    if (address.kind !== "ok") return address.kind === "rejected" && address.code === "NOT_FOUND" ? refuse("ADDRESS_INVALID", "That address is no longer saved. Your balance is unchanged.") : address;
    // The quote carries its destination; it must still be the saved address (both lowercased).
    if (address.value.address !== quote.toAddress) throw new Error(`transfer quote ${quote.id} does not match its saved address`);
  }
  if (profile.walletStatus !== "ready") return refuse("WALLET_NOT_READY", "Your wallet is still being set up.");
  return { quote, flags };
}

const isRefusal = (g: Awaited<ReturnType<typeof gates>>): g is Outcome<never> => "kind" in g;

/**
 * Confirms a send or withdraw quote: the moment money is set aside. Modelled on `confirmCashout` and sharing its
 * per-user mutex (the users row `FOR UPDATE`), so a send and a cash-out confirmed together are serialised
 * and can never overspend. In one transaction, under that lock: consume the step-up code (bound to this
 * quote's kind and id), check limits (the quote's limits version; today's payouts + transfers) and that
 * available covers `amount + buffer`, insert the transfer, post the reserve, mark the quote used and enqueue
 * `transfer.send`. Any refusal or failure leaves none of it. A quote that already has a transfer returns it.
 *
 * D17: a confirm that takes the day's money out to the daily limit, or is refused LIMIT_EXCEEDED, then records
 * the day's limit notice (`noteLimitReached`), in a transaction of its own; a repeated confirm answered with its
 * transfer makes good a notice the first one lost (`noteLimitIfReached`). A limit refusal carries the D20 verify hint.
 *
 * A withdrawal re-screens its address on every confirm (an address can be listed after it was saved). The call
 * is made after the pre-flight and before the code is tried, outside any transaction; anything but `clear`
 * refuses (ADDRESS_BLOCKED, or SCREENING_UNAVAILABLE for `unknown`) with the code unspent and nothing reserved.
 */
export async function confirmTransfer(
  deps: ConfirmTransferDeps,
  userId: string,
  i: { quoteId: string; code: string; kind?: TransferKind },
): Promise<Outcome<ConfirmedTransfer>> {
  if (!isId(i.quoteId)) return refuse("NOT_FOUND", QUOTE_NOT_FOUND);
  const now = deps.clock.now();
  /** A transfer this confirm may answer with: the asked kind only (any, when no kind is given). */
  const answer = (x: TransferRecord): Outcome<ConfirmedTransfer> => (i.kind === undefined || x.kind === i.kind ? ok(confirmed(x)) : refuse("NOT_FOUND", QUOTE_NOT_FOUND));
  /** A repeat of a confirm that committed: its answer, after the limit notice a first try lost is made good. */
  const replay = async (x: TransferRecord): Promise<Outcome<ConfirmedTransfer>> => {
    const a = answer(x);
    if (a.kind === "ok") await noteLimitIfReached(deps, userId, deps.clock.now());
    return a;
  };

  // Pre-flight, without the lock: refuse before the code is tried (and an attempt spent), and answer a
  // repeat confirm without needing a code that is already used. Re-checked under the lock below.
  const pre = await deps.uow.run(async (r): Promise<Outcome<never> | { quote: Quote } | { existing: TransferRecord }> => {
    const profile = await r.accounts.getCashoutProfile(userId);
    if (!profile) return refuse("NOT_FOUND", QUOTE_NOT_FOUND);
    const existing = await r.transfers.findByQuote(userId, i.quoteId);
    if (existing) return { existing };
    return gates(r, userId, i.quoteId, i.kind, profile, now);
  });
  if ("kind" in pre) return pre;
  if ("existing" in pre) return replay(pre.existing);

  // Screening never runs inside a transaction (a slow provider must not hold the user lock). Its verdict is
  // carried into the locked section, which refuses to reserve for a withdrawal without a `clear` one.
  let verdict: "clear" | null = null;
  if (pre.quote.kind === "withdraw") {
    const screened = await screenRefusal(deps.screening, pre.quote.toAddress, "Nothing was sent and your balance is unchanged.");
    if (screened) return screened;
    verdict = "clear";
  }

  // The code is bound to what it authorises: this quote's kind and id. A code for any other subject fails.
  const key: StepUpKey = { userId, purpose: pre.quote.kind, subjectId: pre.quote.id };
  const proof = await verifyStepUpCode(deps, { ...key, code: i.code });
  if (proof.kind !== "ok") {
    // A double tap whose twin committed first has used the code: the answer is the twin's transfer.
    const existing = await deps.uow.run((r) => r.transfers.findByQuote(userId, i.quoteId));
    return existing ? replay(existing) : proof;
  }

  // When the decision was made, and whether it took the day's money out to the limit: set inside, used after commit.
  let decidedAt = now;
  let reached = false;
  const replayed: { transfer: TransferRecord | null } = { transfer: null };
  let outcome: Outcome<ConfirmedTransfer>;
  try {
    outcome = await deps.uow.run(async (r): Promise<Outcome<ConfirmedTransfer>> => {
      // The per-user money-out mutex, shared with cash-out confirm. Everything below reads after it.
      const profile = await r.accounts.lockCashoutProfile(userId);
      if (!profile) throw new Refused(refuse("NOT_FOUND", QUOTE_NOT_FOUND));
      const at = deps.clock.now();
      decidedAt = at;
      const existing = await r.transfers.findByQuote(userId, i.quoteId);
      if (existing) {
        replayed.transfer = existing;
        return answer(existing);
      }
      const g = await gates(r, userId, i.quoteId, i.kind, profile, at, true);
      if (isRefusal(g)) throw new Refused(g);
      const { quote } = g;
      if (quote.kind === "withdraw" && verdict !== "clear") throw new Error(`withdraw quote ${quote.id} reached the reserve without a clear screening`);

      const consumed = await consumeStepUp(r, proof.value, key, at);
      if (consumed.kind !== "ok") throw new Refused(consumed);

      // The limits the person was quoted under, not today's.
      const limits = (await r.config.atVersion("limit_tiers", quote.limitsVersion)).value;
      const risk = (await r.config.atVersion("risk_settings", quote.riskVersion)).value;
      const minUsd = parseUsd(risk.minSendUsd);
      const available = await r.ledger.balance(userAvailable(userId));
      const usedToday = await moneyOutToday(r, userId, at);
      const check = checkLimits({
        amount: quote.amountUsd,
        tier: profile.tier,
        limits,
        usedToday,
        // The reserve is amount + buffer: the balance check is against what is left after the buffer.
        available: usd(available - quote.bufferUsd),
        minUsd,
      });
      if (!check.ok) {
        const missingIds = await missingIdsFor(r, userId, profile.tier, g.flags);
        const hint = verifyHint({ tier: profile.tier, limits, flags: g.flags, amount: quote.amountUsd, usedToday, missingIds });
        throw new Refused(sendLimitRefusal(check, minUsd, perTxOf(limits, profile.tier), hint));
      }
      const daily = limits.tiers[String(profile.tier) as "1" | "2" | "3"]?.dailyUsd;

      const transferId = newId();
      let serial: string | null = null;
      for (let n = 0; n < SERIAL_TRIES && serial === null; n++) {
        const candidate = newSerial(deps.random);
        const inserted = await insertOrTaken(r, {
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
      reached = daily !== undefined && usedToday + quote.amountUsd >= parseUsd(daily);
      if (daily !== undefined) await notePushLimitNear(r, { userId, usedAfter: usd(usedToday + quote.amountUsd), daily: parseUsd(daily), now: at });
      return ok({ transferId, serial, state: "reserved" });
    });
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    outcome = e.outcome;
    reached = outcome.kind === "rejected" && outcome.code === "LIMIT_EXCEEDED";
  }
  if (replayed.transfer) return replay(replayed.transfer);
  if (reached) await noteLimitReached(deps, userId, decidedAt);
  return outcome;
}
