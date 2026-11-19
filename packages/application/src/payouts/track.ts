import type { PayoutState } from "@settle/contracts";
import type { PayoutPatch, PayoutRecord, Repos } from "@settle/ports";
import { isId } from "../links/links.js";
import { applyTransition, payoutTx } from "./applyTransition.js";
import { depositWindowClosed, resolveFunding, safely, type Resolution, type ResolveDeps } from "./resolveFunding.js";

/** The worker topic that reads a payout's provider status and applies it (a webhook said it changed). */
export const PAYOUT_TRACK = "payout.track";

export type TrackDeps = ResolveDeps;

/**
 * Payouts whose provider status is applied as reported: the provider holds, or is about to take, the money,
 * or is sending it back (`returning`: a later `completed` there goes to review), or the reserve was released
 * (`failed`: a progress status there means money left after all, and goes to review with no money effect).
 * The poll tracks none of `returning` and `failed`; a webhook does.
 */
const TRACKED: ReadonlySet<PayoutState> = new Set(["initiated", "funded", "processing", "returning", "failed"]);
const RACE_TRIES = 5;

/**
 * Whether the payout poll reads this payout's provider status (`trackPayout`): `funded` and `processing`;
 * a from-account `initiated`; and a deposit-address `initiated` only once its deposit window plus
 * `depositGraceSeconds` has closed. Until then its own fund job owns it; after that the job never funds
 * it, and a provider failure without chain evidence releases the reserve. A fund job that wins the
 * `initiated → funding` advance first leaves nothing for this to apply (the version check decides).
 */
export async function pollTracks(deps: Pick<TrackDeps, "uow" | "clock">, p: PayoutRecord): Promise<boolean> {
  if (p.state === "funded" || p.state === "processing") return true;
  if (p.state !== "initiated") return false;
  if (p.fundingMode === "from_account") return true;
  const risk = (await deps.uow.run((r) => r.config.atVersion("risk_settings", p.riskVersion))).value;
  return depositWindowClosed(p, risk, deps.clock.now()) === true;
}

/**
 * Reads the provider's status of one payout and applies it.
 * - `initiated`, `funded`, `processing`, `returning`, `failed`: the status as reported. On `completed` the naira paid out is
 *   stored, `completed_at` is set and the complete entry carries the provider's fee (else the quoted fee).
 * - `funding`, `funding_unknown`: `resolveFunding`, so the chain still decides whether money left.
 * - anything else: skipped.
 * A status read that fails or is refused (including PAYOUT_NOT_FOUND), or a status the adapter does not
 * recognise, changes nothing.
 */
export async function trackPayout(deps: TrackDeps, payoutId: string): Promise<Resolution> {
  const p = await deps.uow.run((r) => r.payouts.get(payoutId));
  if (!p) return "skipped";
  if (p.state === "funding" || p.state === "funding_unknown") return resolveFunding(deps, p);
  if (!TRACKED.has(p.state)) return "skipped";

  const status = await safely(() => deps.offramp.status(payoutId), "offramp status");
  if (status.kind !== "ok") {
    deps.log.warn("payout.track", { payoutId, outcome: status.kind, ...(status.kind === "rejected" ? { code: status.code } : {}) });
    return "unchanged";
  }
  const view = status.value;
  for (let tries = 0; tries < RACE_TRIES; tries++) {
    const now = deps.clock.now();
    const result = await payoutTx(deps, async (r, alerts): Promise<Resolution> => {
      const cur = await r.payouts.get(payoutId);
      if (!cur || !TRACKED.has(cur.state)) return "skipped";
      const patch: PayoutPatch = {};
      if (view.status !== cur.providerStatus) patch.providerStatus = view.status;
      if (view.status === "completed") patch.ngnOutKobo = view.ngnOut;
      const a = await applyTransition(r, cur, { t: "status", status: view.status }, { now, alerts, patch, feeUsd: view.feeUsd });
      return a.result;
    });
    if (result !== "conflict") {
      deps.log.info("payout.track", { payoutId, status: view.status, result });
      return result;
    }
  }
  return "conflict";
}

/**
 * Routes a provider `payment_status` hint: when its reference is one of our payout ids, enqueues
 * `payout.track` keyed by the payout and the inbound webhook, so each webhook is tracked once. A hint
 * never carries a status to apply: the worker reads it from the provider. False when it is not ours.
 */
export async function enqueuePaymentStatusHint(r: Repos, h: { reference: string; webhookId: string; now: Date }): Promise<boolean> {
  if (!isId(h.reference)) return false;
  const p = await r.payouts.get(h.reference);
  if (!p) return false;
  await r.outbox.enqueue({ topic: PAYOUT_TRACK, key: `${p.id}:${h.webhookId}`, payload: { payoutId: p.id }, availableAt: h.now });
  return true;
}
