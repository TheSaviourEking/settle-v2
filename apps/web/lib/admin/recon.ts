import { usd as toUsdMicros, type ConfigView, type JournalLegs, type ReconCaseEvent, type ReconRunView } from "@settle/contracts";
import { adjustmentEntry, type AdjustmentSpec } from "@settle/domain";
import { dollarsToMicros } from "../money";
import { usd } from "./format";

/**
 * Reconciliation, adjustments and compliance cases in the console: their words (from the drawing,
 * docs/v2/design/settle-admin.html) and the rules the pages follow. Amounts are micro-USD strings and BigInt only.
 */

export type Template = "credit_user" | "debit_user" | "holder_loss" | "holder_surplus" | "suspense_to_user" | "fee_wallet_sweep" | "reverse";

export const TEMPLATE_LABEL: Record<Template, string> = {
  credit_user: "Credit user",
  debit_user: "Debit user",
  holder_loss: "Settle covers the shortfall",
  holder_surplus: "Hold the surplus",
  suspense_to_user: "Move to user",
  fee_wallet_sweep: "Record a fee wallet sweep",
  reverse: "Reverse",
};
export const templateLabel = (t: string): string => TEMPLATE_LABEL[t as Template] ?? t;

const RECON_KIND: Record<string, string> = {
  wallet_shortfall: "Wallet shortfall",
  wallet_surplus: "Wallet surplus",
  fee_wallet: "Fee wallet",
  negative_balance: "Negative balance",
  reserve_mismatch: "Reservation mismatch",
  payout_mismatch: "Payout mismatch",
  stuck_payout: "Stuck payout",
  stuck_transfer: "Stuck send",
  unsupported_asset: "Unsupported asset",
};
export const reconKindLabel = (k: string): string => RECON_KIND[k] ?? k;

const CASE_KIND: Record<string, string> = {
  person_screen: "Person screening",
  document_review: "Document review",
  id_review: "ID review",
  receive_over_threshold: "Large receipt",
  not_me: "It wasn't me",
};
export const caseKindLabel = (k: string): string => CASE_KIND[k] ?? k;

/** The case kinds a person decides by deciding their check (closing one by hand is refused). */
export const REVIEW_KINDS: ReadonlySet<string> = new Set(["document_review", "person_screen", "id_review"]);

const TEMPLATES_FOR: Record<string, Template[]> = {
  wallet_shortfall: ["debit_user", "holder_loss"],
  wallet_surplus: ["credit_user", "holder_surplus"],
  fee_wallet: ["fee_wallet_sweep"],
};

/** The templates an adjustment for a case of this kind may use (D8); none for any other kind. */
export const templatesFor = (kind: string): Template[] => [...(TEMPLATES_FOR[kind] ?? [])];

/** A case's templates: no second "Hold the surplus" while the case already holds one (the api refuses it). */
export const caseTemplates = (c: { kind: string; heldSurplus: string | null }): Template[] => templatesFor(c.kind).filter((t) => !(t === "holder_surplus" && c.heldSurplus));

/**
 * Whether an adjustment's drawer offers "Reverse": an approved one that is not itself a reversal, has no live
 * reversal already (`liveReversal`), and whose case's suspense allows it (`reverseBlocked` says why not; the drawer
 * shows that instead).
 */
export const reverseOffered = (a: { status: string; template: string; reverseBlocked: string | null; liveReversal: string | null }): boolean =>
  a.status === "approved" && a.template !== "reverse" && a.liveReversal === null && a.reverseBlocked === null;

/** What the form knows about the case: the user (by username), the wallet's holder account, and the amount. */
export type Subject = { username: string | null; holderKey: string; amount: string | undefined };

/** The domain's spec for the preview. `@username` stands in for the user's id, so the leg reads `user:@ada:available`. */
function domainSpec(t: Exclude<Template, "reverse">, s: Subject & { amount: string }): AdjustmentSpec | null {
  const amount = toUsdMicros(BigInt(s.amount));
  switch (t) {
    case "credit_user":
    case "debit_user":
      return s.username ? { template: t, userId: `@${s.username}`, holderKey: s.holderKey, amount } : null;
    case "suspense_to_user":
      return s.username ? { template: t, userId: `@${s.username}`, amount } : null;
    case "holder_loss":
    case "holder_surplus":
      return { template: t, holderKey: s.holderKey, amount };
    case "fee_wallet_sweep":
      return { template: t, amount };
  }
}

export type PreviewLeg = { account: string; debit: string | null; credit: string | null };

/**
 * Every leg the template would post, as `adjustmentEntry` (the domain's own, the one the api posts with) builds it.
 * Null when it can't be built: no amount, no user for a user template, a holder that is not a holder.
 */
export function previewPostings(t: Template, s: Subject): PreviewLeg[] | null {
  if (t === "reverse" || s.amount === undefined || !/^\d+$/.test(s.amount) || BigInt(s.amount) <= 0n) return null;
  const spec = domainSpec(t, { ...s, amount: s.amount });
  if (!spec) return null;
  try {
    return adjustmentEntry(spec, "preview").postings.map((p) => ({
      account: p.accountKey,
      debit: p.amount > 0n ? p.amount.toString() : null,
      credit: p.amount < 0n ? (-p.amount).toString() : null,
    }));
  } catch {
    return null;
  }
}

/** The legs of a journal row or adjustment, debits first, each once: `Dr user:…`, `Cr holder:…`. */
export const legLines = (l: JournalLegs): Array<{ side: "Dr" | "Cr"; account: string }> => [
  ...l.debits.map((account) => ({ side: "Dr" as const, account })),
  ...l.credits.map((account) => ({ side: "Cr" as const, account })),
];

const USER_ACCOUNT = /^user:[^:]+:(available|reserved)$/;

/** Legs with the user's accounts named by username (`user:@ada:available`), as the form's preview names them. */
export function namedLegs(l: JournalLegs, username: string | null): JournalLegs {
  if (!username) return l;
  const name = (k: string) => k.replace(USER_ACCOUNT, `user:@${username}:$1`);
  return { debits: l.debits.map(name), credits: l.credits.map(name) };
}

export type ProposedSpec =
  | { template: "credit_user" | "debit_user"; username: string; holderKey: string; amount: string }
  | { template: "holder_loss" | "holder_surplus"; holderKey: string; amount: string }
  | { template: "suspense_to_user"; username: string; amount: string }
  | { template: "fee_wallet_sweep"; amount: string };

/** The spec `POST /v1/adjustments` takes: the user by username. */
export function specOf(t: Exclude<Template, "reverse">, s: Subject & { amount: string }): ProposedSpec {
  switch (t) {
    case "credit_user":
    case "debit_user":
      return { template: t, username: s.username ?? "", holderKey: s.holderKey, amount: s.amount };
    case "suspense_to_user":
      return { template: t, username: s.username ?? "", amount: s.amount };
    case "holder_loss":
    case "holder_surplus":
      return { template: t, holderKey: s.holderKey, amount: s.amount };
    case "fee_wallet_sweep":
      return { template: t, amount: s.amount };
  }
}

/** Micro-USD as plain dollars for an input: "30.00", "0.384512". At least two decimals, never a float. */
export function plainDollars(micros: string): string {
  const m = BigInt(micros);
  const frac = (m % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "").padEnd(2, "0");
  return `${m / 1_000_000n}.${frac}`;
}

/** At or above the Owner threshold (`adjustmentOwnerAboveUsd`, dollars from /v1/config): an Owner approves it. */
export function needsOwnerAt(amount: string, ownerAboveUsd: string | undefined): boolean {
  const limit = ownerAboveUsd === undefined ? undefined : dollarsToMicros(ownerAboveUsd);
  return limit !== undefined && BigInt(amount) >= BigInt(limit);
}

export const ADJ = {
  enterAmount: "Enter an amount.",
  previewEmpty: "Enter an amount to see the entry.",
  largest: (max: string) => `The largest adjustment is ${usd(max)}.`,
  overCase: (caseAmount: string) => `That is more than this case's ${usd(caseAmount)}. Type CONFIRM to propose it anyway.`,
  typeConfirm: "Type CONFIRM",
  needsOwner: "Needs an Owner to approve.",
  another: "A different admin approves it.",
  untold: "Nothing posts until then, and the user is not told.",
  unknownApprover: "Approver unknown: the settings didn't load. Nothing posts until an admin approves it, and the user is not told.",
  onlyHeld: (held: string) => `Only ${usd(held)} is in suspense for this case.`,
  reversedBy: (serial: string) => `Already reversed by ${serial}. An adjustment is reversed once.`,
  caseCap: (caseAmount: string) => `Hold or write off at most this case's ${usd(caseAmount)}.`,
  mine: "You proposed this. Another admin approves it.",
  notTold: "The user is not told about adjustments.",
} as const;

/**
 * The typed amount, checked: an amount (micro-USD) or the words to show. Above the largest adjustment
 * (`adjustmentMaxUsd`) is refused; above the case's own amount only with CONFIRM typed, and never when `capped`.
 */
export function adjustmentCheck(i: {
  text: string;
  caseAmount: string | null;
  maxUsd: string | undefined;
  typed: string;
  /** A move out of suspense: what suspense holds for the wallet, a ceiling CONFIRM does not lift. */
  held?: string | null | undefined;
  /** Holding or writing off a wallet case's difference: the case amount is a ceiling CONFIRM does not lift. */
  capped?: boolean;
}): { amount: string; over: boolean } | { error: string; over?: true } {
  const amount = dollarsToMicros(i.text);
  if (amount === undefined || BigInt(amount) <= 0n) return { error: ADJ.enterAmount };
  const max = i.maxUsd === undefined ? undefined : dollarsToMicros(i.maxUsd);
  if (max !== undefined && BigInt(amount) > BigInt(max)) return { error: ADJ.largest(max) };
  if (i.held !== undefined && i.held !== null && BigInt(amount) > BigInt(i.held)) return { error: ADJ.onlyHeld(i.held) };
  const over = i.caseAmount !== null && BigInt(amount) > BigInt(i.caseAmount);
  if (over && i.capped) return { error: ADJ.caseCap(i.caseAmount ?? "0") };
  if (over && i.typed.trim() !== "CONFIRM") return { error: ADJ.overCase(i.caseAmount ?? "0"), over: true };
  return { amount, over };
}

/** Where "Run now"'s run is: requested and not started yet, running, or done (completed, partial or failed). */
export function runState(runs: readonly ReconRunView[], runId: string): "waiting" | "running" | "done" {
  const r = runs.find((x) => x.id === runId);
  if (!r || r.status === "requested") return "waiting";
  return r.status === "running" ? "running" : "done";
}

const CHANGE = /^change (\S+) made /;

/** The changes a `not_me` case's chain check lists, oldest first: the snapshots an Owner may restore. */
export const changeIdsOf = (lines: readonly string[]): string[] => lines.flatMap((l) => CHANGE.exec(l)?.[1] ?? []);

/** Whether the chain check refuses an unfreeze (its verdict line). */
export const chainRefused = (lines: readonly string[]): boolean => lines.some((l) => l.startsWith("verdict: refused"));

const amountOf = (d: Record<string, unknown>): string | null => (typeof d["amount"] === "string" && /^-?\d+$/.test(d["amount"]) ? usd(d["amount"]) : null);
const textOf = (d: Record<string, unknown>, k: string): string => (typeof d[k] === "string" ? (d[k] as string) : "");

/** One line of a case's History: what happened, and who did it ("Reconciliation" for the worker, "System" for an expiry). */
export function caseEventLine(e: ReconCaseEvent): { title: string; detail: string; wait: boolean } {
  const d = e.detail;
  const serial = textOf(d, "serial");
  const by = (note: string) => `By ${e.who}.${note ? ` ${note}` : ""}`;
  switch (e.event) {
    case "opened":
      return { title: "Opened", detail: ["Found by reconciliation", amountOf(d)].filter(Boolean).join(", "), wait: false };
    case "seen": {
      const a = amountOf(d);
      return { title: "Seen again", detail: d["recurred"] ? `Back after it cleared${a ? `, ${a}` : ""}` : a ? `Still ${a}` : "", wait: false };
    }
    case "cleared":
      return { title: "Cleared", detail: "A run read the wallet and the difference was gone.", wait: false };
    case "escalated":
      return { title: "Escalated", detail: by(textOf(d, "note")), wait: true };
    case "resolved":
      return { title: "Resolved", detail: by(textOf(d, "note")), wait: false };
    case "adjustment_proposed":
      return { title: "Adjustment proposed", detail: `${serial}, by ${e.who}`, wait: true };
    case "adjustment_posted":
      return { title: "Adjustment posted", detail: `${serial}, approved by ${e.who}`, wait: false };
    case "adjustment_rejected":
      return { title: "Adjustment rejected", detail: `${serial}, by ${e.who}`, wait: false };
    case "adjustment_cancelled":
      return { title: "Adjustment cancelled", detail: d["reason"] === "expired" ? `${serial}, expired after 7 days` : `${serial}, by ${e.who}`, wait: false };
    default:
      return { title: e.event, detail: e.who, wait: false };
  }
}

/** A run's Result cell: Completed, Partial with how many wallets were not read, Failed, or still going. */
export function runResult(r: ReconRunView): { state: string; label: string } {
  switch (r.status) {
    case "completed":
      return { state: "settled", label: "Completed" };
    case "partial":
      return { state: "pending", label: `Partial, ${r.walletsUnchecked.toLocaleString("en-US")} wallets not read` };
    case "failed":
      return { state: "failed", label: "Failed" };
    case "running":
      return { state: "pending", label: "Running" };
    default:
      return { state: "pending", label: "Requested" };
  }
}

/** How long a finished run took: "43 s", "2 min 10 s". Empty while it runs. */
export function runDuration(r: ReconRunView): string {
  if (!r.startedAt || !r.finishedAt) return "";
  const s = Math.max(0, Math.round((new Date(r.finishedAt).getTime() - new Date(r.startedAt).getTime()) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

/** The adjustment limits in dollars, from /v1/config: who must approve, and the largest that may be proposed. */
export function limitsOf(v: Pick<ConfigView, "rows"> | null): { ownerAboveUsd: string | undefined; maxUsd: string | undefined } {
  const at = (k: string) => v?.rows.find((r) => r.path.length === 1 && r.path[0] === k)?.value;
  return { ownerAboveUsd: at("adjustmentOwnerAboveUsd"), maxUsd: at("adjustmentMaxUsd") };
}

const ADJ_STATE: Record<string, string> = { adjustment_proposed: "waiting for approval", adjustment_posted: "posted", adjustment_rejected: "rejected", adjustment_cancelled: "cancelled" };

/** A case's adjustments, from its history: each serial and where it stands now. */
export function adjustmentsOf(events: readonly ReconCaseEvent[]): Array<{ serial: string; state: string }> {
  const out = new Map<string, string>();
  for (const e of events) {
    const serial = typeof e.detail["serial"] === "string" ? e.detail["serial"] : null;
    const w = ADJ_STATE[e.event];
    if (serial && w) out.set(serial, w);
  }
  return [...out].map(([serial, state]) => ({ serial, state }));
}

/** The case's adjustment still waiting for approval, if any: while it waits, nothing else is proposed and the case is not resolved. */
export const pendingAdjustment = (events: readonly ReconCaseEvent[]): string | null => adjustmentsOf(events).find((a) => a.state === ADJ_STATE["adjustment_proposed"])?.serial ?? null;

/** How much "Move to user" may move: what suspense holds for a surplus wallet with a known user; null offers no move. */
export function moveLimit(c: { kind: string; userName: string | null; suspenseHeld: string | null }): string | null {
  if (c.kind !== "wallet_surplus" || !c.userName || c.suspenseHeld === null) return null;
  return BigInt(c.suspenseHeld) > 0n ? c.suspenseHeld : null;
}

const AND_THEN = "Every device is signed out, held recoveries end and the account is unfrozen.";

/** The Owner's contact confirm: the contacts as they were before a change, or as they are now. Names no contact it can't show. */
export function contactsConfirm(keep: "current" | { snapshotOf: string }): { title: string; why: string } {
  if (keep === "current") return { title: "Keep the contacts as they are now?", why: `The account keeps the contacts it has now. ${AND_THEN}` };
  const chg = keep.snapshotOf.slice(0, 8);
  return { title: `Restore the contacts as they were before change ${chg}?`, why: `The account's contacts go back to how they were before change ${chg}. ${AND_THEN}` };
}
