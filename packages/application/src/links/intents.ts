import { newId, ok, rejected, type Asset, type Chain, type ChainAddress, type Outcome, type Usd } from "@settle/contracts";
import type { Clock, UnitOfWork } from "@settle/ports";
import { cleanText } from "./text.js";
import { CENT, cleanNote, MIN_PAYMENT } from "./links.js";

/** Chain/asset pairs payers may be asked to pay on. Built by the composition root: enabled tokens that the wallet provider can receive. */
export type Payable = ReadonlyArray<{ chain: Chain; asset: Asset }>;
export type IntentDeps = { uow: UnitOfWork; clock: Clock; payable: Payable };

export const INTENT_WINDOW_MS = 2 * 60 * 60_000;
export const PAYER_NAME_MAX = 60;
/** Open, unexpired intents per payee: bounds how many an attacker can plant for oldest-first matching. */
export const MAX_LIVE_INTENTS = 20;

export async function createIntent(
  deps: IntentDeps,
  i: { username: string; slug?: string; payerName: string; note?: string; amount: Usd },
): Promise<Outcome<{ intentId: string; addresses: ChainAddress[]; expiresAt: Date }>> {
  // Stored as plain text; the web layer escapes it on output.
  const payerName = cleanText(i.payerName, PAYER_NAME_MAX);
  if (payerName === null || payerName === "") {
    return rejected("VALIDATION", `Name must be 1-${PAYER_NAME_MAX} characters, with no control or invisible characters`);
  }
  const n = cleanNote(i.note);
  if (!n) return rejected("VALIDATION", "Note must be at most 80 characters");
  if (typeof i.amount !== "bigint" || i.amount < MIN_PAYMENT) return rejected("VALIDATION", "Amount must be at least $1");
  if (i.amount % CENT !== 0n) return rejected("VALIDATION", "Amounts are in whole cents");

  const now = deps.clock.now();
  const expiresAt = new Date(now.getTime() + INTENT_WINDOW_MS);
  const intentId = newId();

  return deps.uow.run(async (r): Promise<Outcome<{ intentId: string; addresses: ChainAddress[]; expiresAt: Date }>> => {
    const payee = await r.links.findPayee(i.username.trim().toLowerCase());
    if (!payee) return rejected("NOT_FOUND", "Payment page not found");
    if (payee.walletStatus !== "ready") return rejected("PROVIDER_UNAVAILABLE", "This person can't receive payments yet");

    let linkId: string | null = null;
    if (i.slug !== undefined) {
      // Resolved inside the payee's own links, so another user's slug never matches.
      const link = await r.links.getLinkBySlug(payee.userId, i.slug);
      if (!link) return rejected("NOT_FOUND", "Payment link not found");
      if (link.status !== "open") return rejected("CONFLICT", "This payment link is closed");
      if (link.expiresAt && link.expiresAt.getTime() <= now.getTime()) return rejected("NOT_FOUND", "Payment link not found");
      if (link.amount !== null && link.amount !== i.amount) {
        return rejected("VALIDATION", "This link is for a fixed amount");
      }
      linkId = link.id;
    }

    const stored = await r.links.walletAddresses(payee.userId);
    const addresses = stored.filter((a) => deps.payable.some((p) => p.chain === a.chain));
    if (addresses.length === 0) return rejected("PROVIDER_UNAVAILABLE", "This person can't receive payments yet");

    // Serialise per payee so concurrent creates cannot overshoot the cap.
    await r.links.lockIntents(payee.userId);
    if ((await r.links.countLiveIntents(payee.userId, now)) >= MAX_LIVE_INTENTS) {
      return rejected("RATE_LIMITED", "Too many open payments for this person. Nothing was changed. Try again later.");
    }
    await r.links.insertIntent({
      id: intentId,
      userId: payee.userId,
      linkId,
      payerName,
      note: n.note,
      amount: i.amount,
      createdAt: now,
      expiresAt,
    });
    return ok({ intentId, addresses, expiresAt });
  });
}
