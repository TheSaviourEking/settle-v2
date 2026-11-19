import type { Outcome, ProviderPayoutStatus, RiskSettings } from "@settle/contracts";
import { REQUIRED_CONFIRMATIONS, transition, type PayoutEvent } from "@settle/domain";
import type { ChainObserver, ObservedTransfer, OfframpProvider, OfframpView, PayoutPatch, PayoutRecord } from "@settle/ports";
import { applyTransition, payoutTx, type PayoutJobDeps } from "./applyTransition.js";

/**
 * The `failure_reason` of a payout released because its funding was never seen on chain by the time the
 * deposit window closed. Watched for a late transfer (`watchLateFunding`).
 */
export const FUNDING_UNSEEN = "funding_unseen";
/**
 * The `failure_reason` prefix of a payout released because its transfer was rejected
 * (`transfer_rejected:<code>`). A transfer was attempted, and a provider's refusal can be wrong, so these
 * are watched for a late transfer too. On the other release paths (drift or deposit mismatch at initiate,
 * a declined initiate, a never-funded provider failure) no transfer was ever attempted.
 */
export const TRANSFER_REJECTED = "transfer_rejected:";

export type ResolveDeps = PayoutJobDeps & { offramp: OfframpProvider; observer: ChainObserver };

/** `skipped`: not a payout this resolves (any state but funding and funding_unknown). */
export type Resolution = "applied" | "unchanged" | "conflict" | "skipped";

/** Bounds one resolution's chain reading (each scan covers up to the observer's block window). */
const MAX_SCANS = 20;
const FAILURES: ReadonlySet<ProviderPayoutStatus> = new Set(["failed", "reversed", "blocked"]);

export async function safely<T>(call: () => Promise<Outcome<T>>, what: string): Promise<Outcome<T>> {
  try {
    return await call();
  } catch {
    return { kind: "unknown", evidence: `${what} threw` };
  }
}

/**
 * Whether the funding transfer reached the deposit address, from the chain alone (D6): scanned from the
 * block captured before the transfer up to the current head.
 * - true: one confirmed USDC transfer of at least the deposit amount (our funding is a single transfer of
 *   exactly that amount; summing would let anyone's dust add up to "funded")
 * - false: the whole range was read and holds no USDC transfer to it
 * - undefined: no conclusion (a read failed, the range is not fully read, a transfer is still confirming,
 *   or only smaller transfers arrived: dust is neither proof of funding nor of its absence)
 */
/** One confirmed USDC transfer of at least the deposit amount: the only proof that the funding landed. */
export const fundsDeposit = (t: ObservedTransfer, amount: bigint): boolean =>
  t.asset === "USDC" && Number.isSafeInteger(t.confirmations) && t.confirmations >= REQUIRED_CONFIRMATIONS.base && t.amount !== null && t.amount >= amount;

export async function depositSeenOnChain(observer: ChainObserver, p: PayoutRecord): Promise<boolean | undefined> {
  const amount = p.depositAmountUsd;
  if (!p.depositAddress || p.fundingFromBlock === null || amount === null) return undefined;
  const head = await safely(() => observer.head("base"), "chain head");
  if (head.kind !== "ok") return undefined;
  const found: ObservedTransfer[] = [];
  let from = p.fundingFromBlock;
  for (let n = 0; n < MAX_SCANS && from <= head.value; n++) {
    const scan = await safely(() => observer.transfersTo("base", [p.depositAddress ?? ""], from), "chain scan");
    if (scan.kind !== "ok" || scan.value.scannedTo < from) return undefined;
    found.push(...scan.value.transfers.filter((t) => t.asset === "USDC"));
    from = scan.value.scannedTo + 1n;
  }
  if (found.some((t) => fundsDeposit(t, amount))) return true;
  if (found.length > 0 || from <= head.value) return undefined;
  return false;
}

/**
 * Whether the payout's deposit window, plus `depositGraceSeconds`, has closed at `now`; undefined when the
 * payout has no deposit expiry.
 */
export function depositWindowClosed(p: PayoutRecord, risk: Pick<RiskSettings, "depositGraceSeconds">, now: Date): boolean | undefined {
  const expiresAt = p.depositExpiresAt;
  return expiresAt ? now.getTime() > expiresAt.getTime() + risk.depositGraceSeconds * 1000 : undefined;
}

async function apply(deps: ResolveDeps, payoutId: string, expect: PayoutRecord["state"], event: PayoutEvent, extra: { patch?: PayoutPatch; view?: OfframpView } = {}): Promise<Resolution> {
  const now = deps.clock.now();
  return payoutTx(deps, async (r, alerts): Promise<Resolution> => {
    const p = await r.payouts.get(payoutId);
    if (!p || p.state !== expect) return "skipped";
    const patch: PayoutPatch = { ...extra.patch };
    // A release because nothing was seen: the late funding watch keeps looking for 7 days.
    if (p.state === "funding_unknown" && transition(p.state, event).next === "failed") patch.failureReason = FUNDING_UNSEEN;
    const view = extra.view;
    if (view && view.status !== p.providerStatus) patch.providerStatus = view.status;
    if (view?.status === "completed") patch.ngnOutKobo = view.ngnOut;
    const a = await applyTransition(r, p, event, { now, alerts, patch, feeUsd: view?.feeUsd ?? null });
    return a.result;
  });
}

/**
 * Called by the payout poll for `funding` and `funding_unknown` payouts. Never moves a payout back
 * towards a transfer: `funding` only ever becomes `funding_unknown` here.
 * - `funding` older than `fundingStaleSeconds` (the fund job died mid-call) → `funding_stale`
 * - `funding_unknown` → the provider's status, plus chain evidence where the machine weighs it, decide.
 *   A status read that fails, or that does not know the payout (`PAYOUT_NOT_FOUND`), changes nothing.
 */
export async function resolveFunding(deps: ResolveDeps, payout: PayoutRecord): Promise<Resolution> {
  const now = deps.clock.now();
  const risk = (await deps.uow.run((r) => r.config.atVersion("risk_settings", payout.riskVersion))).value;

  if (payout.state === "funding") {
    if (now.getTime() - payout.updatedAt.getTime() <= risk.fundingStaleSeconds * 1000) return "unchanged";
    return apply(deps, payout.id, "funding", { t: "funding_stale" });
  }
  if (payout.state !== "funding_unknown") return "skipped";

  const status = await safely(() => deps.offramp.status(payout.id), "offramp status");
  if (status.kind !== "ok") {
    // Ruling: "not found" is no proof that nothing was sent. Only the D6 rule below releases.
    deps.log.warn("payout.resolve_funding", { payoutId: payout.id, outcome: status.kind, ...(status.kind === "rejected" ? { code: status.code } : {}) });
    return "unchanged";
  }
  const view = status.value;
  const weighsChain = view.status === "awaiting_deposit" || FAILURES.has(view.status);
  const seen = weighsChain ? await depositSeenOnChain(deps.observer, payout) : undefined;
  const windowClosed = depositWindowClosed(payout, risk, now);
  const event: PayoutEvent = {
    t: "status",
    status: view.status,
    ...(seen === undefined ? {} : { depositSeenOnChain: seen }),
    ...(windowClosed === undefined ? {} : { windowClosed }),
  };
  const result = await apply(deps, payout.id, "funding_unknown", event, { view });
  deps.log.info("payout.resolve_funding", { payoutId: payout.id, status: view.status, seen: seen ?? null, windowClosed: windowClosed ?? null, result });
  return result;
}
