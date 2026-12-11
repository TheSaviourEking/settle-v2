import { normalizeAddress, parseUsd, usd, type Chain, type Usd } from "@settle/contracts";
import { holder, opensCase, REQUIRED_CONFIRMATIONS, reconRunLabel, reconSeverity, settleFeeWallet, walletVariance } from "@settle/domain";
import {
  ReconRunNotRunningError,
  type ChainObserver,
  type Clock,
  type Logger,
  type OfframpProvider,
  type ReconCaseKind,
  type ReconDirection,
  type Repos,
  type UnitOfWork,
  type WalletProvider,
} from "@settle/ports";

/** The outbox topic of "Run now": its handler only records a requested run (D5). */
export const RECON_RUN_TOPIC = "recon.run";
/** The `recon.run` payload: both uuids. */
export type ReconRunPayload = { runId: string; requestedBy: string };

/** A run's deadline (D5). A run still `running` 5 minutes past it is marked abandoned by the next start. */
export const RECON_PASS_TIMEOUT_MS = 600_000;
/** How long past its deadline a run is left alone before the next start marks it abandoned. */
const ABANDON_GRACE_MS = 300_000;
/** Most terminal payouts checked against the provider per run (D2.5). */
export const PAYOUT_RECON_BATCH = 50;
/** A terminal payout is checked against the provider at least this long after it turned terminal (D2.5). */
export const PAYOUT_RECON_SETTLE_MS = 600_000;
/** The most addresses one `tokenBalances` call reads (the port's limit). */
const BALANCE_BATCH = 50;
/** The chain the cash-out fee is paid on (the offramp's only asset is base USDC). */
const FEE_WALLET_CHAIN: Chain = "base";
const FEE_SUBJECT = settleFeeWallet();

export type ReconDeps = {
  uow: UnitOfWork;
  clock: Clock;
  observer: ChainObserver;
  wallet: WalletProvider;
  offramp: OfframpProvider;
  /** Where Settle's cash-out fee is paid on chain (env OFFRAMP_FEE_RECIPIENT). */
  feeRecipient: string;
  chains: readonly Chain[];
  log: Logger;
  /**
   * Aborted by a stopping worker or the pass deadline: the run ends `failed` and writes no more, with `error_code`
   * `deadline` when the reason is a `TimeoutError` (AbortSignal.timeout), else `stopped`.
   */
  signal?: AbortSignal;
};

export type ReconRunInput = { runId: string; trigger: "scheduled" | "manual"; requestedBy: string | null };
export type ReconRunOutcome = { status: "completed" | "partial" | "failed" | "busy"; found: number; opened: number };

/** The run was told to stop between two subjects. */
class ReconStopped extends Error {
  constructor() {
    super("recon run stopped");
    this.name = "ReconStopped";
  }
}

/** One reading of a subject that has no timing lag: it opens or updates a case on first sight. */
type Finding = {
  kind: Exclude<ReconCaseKind, "wallet_shortfall" | "wallet_surplus" | "fee_wallet">;
  /** As observed: `surplus` for more than the books say (a reserve above its open items, money held on chain), else `shortfall`. */
  direction: "shortfall" | "surplus";
  subjectKey: string;
  userId: string | null;
  amount: bigint;
  ledger: bigint | null;
  chain: bigint | null;
  detail?: Record<string, unknown>;
};

/** A wallet's (or the fee wallet's) reading: `null` amounts when it could not be read. */
type Reading = { ledger: Usd; chain: Usd | null; inFlight: Usd };

const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);
/** AbortSignal.timeout aborts with a DOMException named TimeoutError (AbortSignal.any passes the reason on). */
const isTimeout = (reason: unknown): boolean => typeof reason === "object" && reason !== null && (reason as { name?: unknown }).name === "TimeoutError";

/**
 * One reconciliation run (D1 to D7): it compares the ledger with the chain and with the provider, records what it
 * read, and opens or updates cases. It never corrects money: no journal entry is ever posted. An `unknown` answer
 * only marks its subject unchecked (D4), never zero, and never opens, updates or clears a case.
 */
export async function runReconciliation(deps: ReconDeps, i: ReconRunInput): Promise<ReconRunOutcome> {
  const startedAt = deps.clock.now();
  const started = await deps.uow.run((r) =>
    r.recon.startRun({
      id: i.runId,
      label: reconRunLabel(startedAt),
      trigger: i.trigger,
      requestedBy: i.requestedBy,
      startedAt,
      staleBefore: new Date(startedAt.getTime() - RECON_PASS_TIMEOUT_MS - ABANDON_GRACE_MS),
    }),
  );
  if (!started) return { status: "busy", found: 0, opened: 0 };

  const run = new Run(deps, i.runId, startedAt);
  try {
    await run.all();
  } catch (e) {
    if (e instanceof ReconRunNotRunningError) {
      // Marked abandoned by a later start: that run owns the books now, and this one writes nothing more.
      deps.log.warn("recon.run_abandoned", { runId: i.runId });
      return { status: "failed", found: run.found, opened: run.opened };
    }
    const errorCode = e instanceof ReconStopped ? (isTimeout(deps.signal?.reason) ? "deadline" : "stopped") : "error";
    if (errorCode === "error") deps.log.error("recon.run", { runId: i.runId, outcome: "error", errorName: errorName(e) }, e);
    await run.finish("failed", errorCode);
    return { status: "failed", found: run.found, opened: run.opened };
  }
  const status = run.unchecked ? "partial" : "completed";
  // False: abandoned by a later start after its last write; the row says failed, and so does the answer.
  const finished = await run.finish(status, null);
  return { status: finished ? status : "failed", found: run.found, opened: run.opened };
}

class Run {
  found = 0;
  opened = 0;
  /** A wallet or the fee wallet could not be read: the run ends `partial` (D5). */
  unchecked = false;
  private walletsChecked = 0;
  private walletsUnchecked = 0;
  private ledgerTotal = 0n;
  private chainTotal = 0n;
  private blockNumber: bigint | null = null;
  private infoBelow: Usd = usd(1_000_000n);
  private feeAllowance: Usd = usd(0n);
  private stuckMs = 1_800_000;

  constructor(
    private readonly deps: ReconDeps,
    private readonly runId: string,
    private readonly now: Date,
  ) {}

  private tx<T>(fn: (r: Repos) => Promise<T>): Promise<T> {
    return this.deps.uow.run(fn);
  }

  private checkpoint(): void {
    if (this.deps.signal?.aborted) throw new ReconStopped();
  }

  async all(): Promise<void> {
    this.checkpoint();
    const risk = (await this.tx((r) => r.config.effective("risk_settings", this.now))).value;
    this.infoBelow = parseUsd(risk.reconInfoBelowUsd);
    this.feeAllowance = parseUsd(risk.reconPayoutFeeAllowanceUsd);
    this.stuckMs = risk.reconStuckSeconds * 1000;
    await this.wallets();
    await this.ledgerChecks();
    await this.payouts();
  }

  /** False when the run is no longer running (it was marked abandoned). */
  async finish(status: "completed" | "partial" | "failed", errorCode: string | null): Promise<boolean> {
    const noneRead = this.walletsChecked === 0 && this.walletsUnchecked > 0;
    return this.tx((r) =>
      r.recon.finishRun(this.runId, {
        status,
        finishedAt: this.deps.clock.now(),
        blockNumber: this.blockNumber,
        walletsChecked: this.walletsChecked,
        walletsUnchecked: this.walletsUnchecked,
        found: this.found,
        opened: this.opened,
        errorCode,
        ledgerTotal: noneRead ? null : usd(this.ledgerTotal),
        chainTotal: noneRead ? null : usd(this.chainTotal),
      }),
    );
  }

  // ---- 1 and 2: wallets and the fee wallet, against the chain (D1, D3, D4) ------------------------------

  /**
   * Every address read at `head − REQUIRED_CONFIRMATIONS`, per chain. A failed head read leaves every address on that
   * chain unread (never read at "latest"). Returns each read address's USDC amount; unread ones are absent.
   */
  private async readChain(chain: Chain, addresses: string[]): Promise<Map<string, Usd>> {
    const read = new Map<string, Usd>();
    const head = await this.deps.observer.head(chain);
    if (head.kind !== "ok") return read;
    const atBlock = head.value - BigInt(REQUIRED_CONFIRMATIONS[chain]);
    if (atBlock < 0n) return read;
    if (this.blockNumber === null) this.blockNumber = atBlock;
    const wanted = [...new Set(addresses.map((a) => normalizeAddress(chain, a)))];
    for (let n = 0; n < wanted.length; n += BALANCE_BATCH) {
      this.checkpoint();
      const batch = wanted.slice(n, n + BALANCE_BATCH);
      const got = await this.deps.observer.tokenBalances(chain, batch, atBlock);
      if (got.kind !== "ok") continue; // the whole batch stays unread
      const asked = new Set(batch);
      // One entry per address and token read: an address with no USDC entry was not read, and stays unchecked.
      for (const b of got.value) {
        const a = normalizeAddress(chain, b.address);
        if (asked.has(a) && b.asset === "USDC") read.set(a, usd((read.get(a) ?? 0n) + b.amount));
      }
    }
    return read;
  }

  private async wallets(): Promise<void> {
    const { byChain, holders, inFlight, unresolved, feeLedger } = await this.tx(async (r) => {
      const byChain = new Map<Chain, Awaited<ReturnType<typeof r.recon.reconWallets>>>();
      for (const c of this.deps.chains) byChain.set(c, await r.recon.reconWallets(c));
      return {
        byChain,
        holders: await r.recon.holderBalances(),
        inFlight: await r.recon.inFlightByHolder(this.feeAllowance),
        unresolved: {
          wallet_shortfall: new Set(await r.recon.unresolvedSubjects("wallet_shortfall")),
          wallet_surplus: new Set(await r.recon.unresolvedSubjects("wallet_surplus")),
          fee_wallet: new Set(await r.recon.unresolvedSubjects("fee_wallet")),
        },
        feeLedger: await r.recon.feeWalletBalance(),
      };
    });

    // Each holder's chain amount, summed over its addresses on every chain; one unread address leaves it unchecked.
    const owners = new Map<string, { userId: string; providerAccountId: string; chain: bigint; unread: boolean }>();
    let feeChain: Usd | null = null;
    for (const chain of this.deps.chains) {
      const wallets = byChain.get(chain) ?? [];
      const withFee = chain === FEE_WALLET_CHAIN ? [...wallets.map((w) => w.address), this.deps.feeRecipient] : wallets.map((w) => w.address);
      const read = await this.readChain(chain, withFee);
      for (const w of wallets) {
        const key = holder(w.provider, w.providerAccountId, "USDC");
        const o = owners.get(key) ?? { userId: w.userId, providerAccountId: w.providerAccountId, chain: 0n, unread: false };
        const amount = read.get(normalizeAddress(chain, w.address));
        if (amount === undefined) o.unread = true;
        else o.chain += amount;
        owners.set(key, o);
      }
      if (chain === FEE_WALLET_CHAIN) feeChain = read.get(normalizeAddress(chain, this.deps.feeRecipient)) ?? null;
    }

    for (const [key, o] of owners) {
      this.checkpoint();
      const reading: Reading = { ledger: holders.get(key) ?? usd(0n), chain: o.unread ? null : usd(o.chain), inFlight: inFlight.get(key) ?? usd(0n) };
      if (reading.chain === null) {
        this.walletsUnchecked++;
      } else {
        this.walletsChecked++;
        this.ledgerTotal += reading.ledger;
        this.chainTotal += reading.chain;
      }
      await this.walletSubject(key, o.userId, o.providerAccountId, reading, unresolved);
    }

    this.checkpoint();
    await this.feeWallet({ ledger: feeLedger, chain: feeChain, inFlight: usd(0n) }, unresolved.fee_wallet);
  }

  /** D4 for one wallet: unread marks it unchecked; a direction seen in two runs that read it opens or updates a case. */
  private async walletSubject(
    subjectKey: string,
    userId: string,
    providerAccountId: string,
    reading: Reading,
    unresolved: { wallet_shortfall: Set<string>; wallet_surplus: Set<string> },
  ): Promise<void> {
    if (reading.chain === null) {
      this.unchecked = true;
      // Unread: its cases are neither seen nor cleared, and its streak neither advances nor resets.
      await this.tx((r) => r.recon.observe(this.observation("wallet_shortfall", subjectKey, "unchecked", 0n, null, null, null)));
      return;
    }
    const v = walletVariance({ ledger: reading.ledger, chain: reading.chain, inFlightMax: reading.inFlight });
    const kinds = ["wallet_shortfall", "wallet_surplus"] as const;
    const kindOf = v.direction === "shortfall" ? "wallet_shortfall" : v.direction === "surplus" ? "wallet_surplus" : null;
    for (const kind of kinds) {
      if (kind === kindOf) {
        await this.twoRunFinding(kind, subjectKey, userId, v.direction as "shortfall" | "surplus", v.amount, reading, unresolved[kind].has(subjectKey), providerAccountId);
      } else if (unresolved[kind].has(subjectKey)) {
        await this.explained(kind, subjectKey, reading);
      }
    }
  }

  /** The fee wallet: explained only when the ledger equals the chain; the same two-run rule as the wallets. */
  private async feeWallet(reading: Reading, unresolved: Set<string>): Promise<void> {
    if (reading.chain === null) {
      this.unchecked = true;
      await this.tx((r) => r.recon.observe(this.observation("fee_wallet", FEE_SUBJECT, "unchecked", 0n, null, null, null)));
      return;
    }
    const v = walletVariance({ ledger: reading.ledger, chain: reading.chain, inFlightMax: usd(0n) });
    if (v.direction === "none") {
      if (unresolved.has(FEE_SUBJECT)) await this.explained("fee_wallet", FEE_SUBJECT, reading);
      return;
    }
    await this.twoRunFinding("fee_wallet", FEE_SUBJECT, null, v.direction, v.amount, reading, unresolved.has(FEE_SUBJECT), null);
  }

  /** A subject with an unresolved case, read and explained: recorded as `none`, and its case marked cleared (D7). */
  private async explained(kind: "wallet_shortfall" | "wallet_surplus" | "fee_wallet", subjectKey: string, reading: Reading): Promise<void> {
    await this.tx(async (r) => {
      await r.recon.observe(this.observation(kind, subjectKey, "none", 0n, reading.ledger, reading.chain, reading.inFlight));
      await r.recon.markCleared(kind, subjectKey, this.runId, this.now);
    });
  }

  /**
   * An unexplained wallet or fee wallet reading. It is always observed; it opens or updates a case only when the last
   * earlier run that read the subject saw the same direction (D4). A wallet case that opens carries the provider's
   * own balance as a second witness (D1), asked once, outside any transaction.
   */
  private async twoRunFinding(
    kind: "wallet_shortfall" | "wallet_surplus" | "fee_wallet",
    subjectKey: string,
    userId: string | null,
    direction: "shortfall" | "surplus",
    amount: Usd,
    reading: Reading,
    hasCase: boolean,
    providerAccountId: string | null,
  ): Promise<void> {
    this.found++;
    const prev = await this.tx((r) => r.recon.previousReading(kind, subjectKey, this.now));
    const opens = opensCase(prev, { direction });
    const witness = opens && !hasCase && providerAccountId !== null ? { provider: await this.providerBalance(providerAccountId) } : undefined;
    const severity = reconSeverity(kind, amount, this.infoBelow);
    const result = await this.tx(async (r) => {
      await r.recon.observe(this.observation(kind, subjectKey, direction, amount, reading.ledger, reading.chain, reading.inFlight));
      if (!opens) return null;
      return r.recon.openOrUpdateCase({
        kind,
        subjectKey,
        userId,
        severity,
        amount,
        ledger: reading.ledger,
        chain: reading.chain,
        runId: this.runId,
        at: this.now,
        ...(witness ? { detail: witness } : {}),
      });
    });
    if (result) this.afterCase(result, kind, severity);
  }

  /** The wallet provider's USDC balance for the account on the reconciled chains, or `unknown`. Evidence only. */
  private async providerBalance(providerAccountId: string): Promise<string> {
    const got = await this.deps.wallet.balances(providerAccountId);
    if (got.kind !== "ok") return "unknown";
    const chains = new Set<Chain>(this.deps.chains);
    return got.value
      .filter((b) => b.asset === "USDC" && chains.has(b.chain))
      .reduce((sum, b) => sum + b.amount, 0n)
      .toString();
  }

  // ---- 3, 4, 6 and 7: the ledger's own invariants (first sight) -------------------------------------------

  private async ledgerChecks(): Promise<void> {
    this.checkpoint();
    const stuckBefore = new Date(this.now.getTime() - this.stuckMs);
    const { findings, unresolved } = await this.tx(async (r) => {
      const findings: Finding[] = [];
      for (const n of await r.recon.negativeUserBalances()) {
        findings.push({ kind: "negative_balance", direction: "shortfall", subjectKey: n.accountKey, userId: n.userId, amount: n.amount, ledger: -n.amount, chain: null });
      }
      for (const m of await r.recon.reserveMismatches()) {
        const diff = m.reserved > m.open ? m.reserved - m.open : m.open - m.reserved;
        findings.push({ kind: "reserve_mismatch", direction: m.reserved > m.open ? "surplus" : "shortfall", subjectKey: `user:${m.userId}:reserved`, userId: m.userId, amount: diff, ledger: m.reserved, chain: null, detail: { open: m.open.toString() } });
      }
      for (const s of await r.recon.stuck(stuckBefore)) {
        findings.push({ kind: s.kind, direction: "shortfall", subjectKey: s.id, userId: s.userId, amount: s.amount, ledger: null, chain: null, detail: { since: s.since.toISOString() } });
      }
      for (const d of await r.recon.unsupportedDeposits()) {
        findings.push({ kind: "unsupported_asset", direction: "surplus", subjectKey: d.id, userId: d.userId, amount: d.rawAmount, ledger: null, chain: d.rawAmount, detail: { tokenContract: d.tokenContract } });
      }
      const kinds = ["negative_balance", "reserve_mismatch", "stuck_payout", "stuck_transfer", "unsupported_asset"] as const;
      const unresolved = new Map<Finding["kind"], string[]>();
      for (const k of kinds) unresolved.set(k, await r.recon.unresolvedSubjects(k));
      return { findings, unresolved };
    });

    for (const f of findings) {
      this.checkpoint();
      await this.firstSight(f);
    }
    // Re-checked every run: an unresolved case whose finding is gone is marked cleared (it stays open, D7).
    for (const [kind, subjects] of unresolved) {
      const seen = new Set(findings.filter((f) => f.kind === kind).map((f) => f.subjectKey));
      for (const subjectKey of subjects) {
        if (seen.has(subjectKey)) continue;
        this.checkpoint();
        await this.tx((r) => r.recon.markCleared(kind, subjectKey, this.runId, this.now));
      }
    }
  }

  private async firstSight(f: Finding, also?: (r: Repos) => Promise<void>): Promise<void> {
    this.found++;
    const severity = reconSeverity(f.kind, usd(f.amount), this.infoBelow);
    const result = await this.tx(async (r) => {
      await r.recon.observe(this.observation(f.kind, f.subjectKey, f.direction, f.amount, f.ledger, f.chain, null));
      const c = await r.recon.openOrUpdateCase({
        kind: f.kind,
        subjectKey: f.subjectKey,
        userId: f.userId,
        severity,
        amount: f.amount,
        ledger: f.ledger,
        chain: f.chain,
        runId: this.runId,
        at: this.now,
        ...(f.detail ? { detail: f.detail } : {}),
      });
      if (also) await also(r);
      return c;
    });
    this.afterCase(result, f.kind, severity);
  }

  // ---- 5: terminal payouts against the provider (checked once, never cleared) ----------------------------

  private async payouts(): Promise<void> {
    this.checkpoint();
    const due = await this.tx((r) => r.recon.payoutsToReconcile(new Date(this.now.getTime() - PAYOUT_RECON_SETTLE_MS), PAYOUT_RECON_BATCH));
    for (const p of due) {
      this.checkpoint();
      // The payout id is the offramp reference.
      const got = await this.deps.offramp.status(p.id);
      const at = this.now;
      if (got.kind === "unknown" || (got.kind === "rejected" && got.code !== "PAYOUT_NOT_FOUND")) {
        // No usable answer (an outage, or refused credentials): never a finding. Left for the next run, behind the
        // payouts not yet tried.
        this.deps.log.warn("recon.payout_unread", { payoutId: p.id, outcome: got.kind, ...(got.kind === "rejected" ? { code: got.code.slice(0, 60) } : {}) });
        await this.tx((r) => r.recon.markPayoutTried(p.id, at));
        continue;
      }
      // PAYOUT_NOT_FOUND: the provider does not know a payout we hold as terminal, which is itself a mismatch.
      const provider = got.kind === "ok" ? got.value.status : "not_found";
      const matches =
        // Given up before the provider accepted it (reserve released, nothing funded): not found is the right answer.
        (p.state === "failed" && !p.initiated && provider === "not_found") ||
        (p.state === "completed" && provider === "completed") ||
        ((p.state === "failed" || p.state === "returned") && (provider === "failed" || provider === "reversed" || provider === "blocked"));
      if (matches) {
        await this.tx((r) => r.recon.markPayoutReconciled(p.id, at));
        continue;
      }
      const record = await this.tx((r) => r.payouts.get(p.id));
      await this.firstSight(
        { kind: "payout_mismatch", direction: "shortfall", subjectKey: p.id, userId: record?.userId ?? null, amount: record?.amountUsd ?? 0n, ledger: null, chain: null, detail: { ours: p.state, provider } },
        (r) => r.recon.markPayoutReconciled(p.id, at),
      );
    }
  }

  // ---- shared -----------------------------------------------------------------------------------------------

  private afterCase(c: { serial: string; opened: boolean }, kind: ReconCaseKind, severity: "critical" | "warn" | "info"): void {
    if (!c.opened) return;
    this.opened++;
    // A critical case is an alert (error level, Task 3); fields are the serial, kind and severity only.
    if (severity === "critical") this.deps.log.error("recon.case_opened", { serial: c.serial, kind, severity });
    else this.deps.log.info("recon.case_opened", { serial: c.serial, kind, severity });
  }

  private observation(kind: ReconCaseKind, subjectKey: string, direction: ReconDirection, amount: bigint, ledger: bigint | null, chain: bigint | null, inFlight: bigint | null) {
    return { runId: this.runId, kind, subjectKey, direction, amount, ledger, chain, inFlight, at: this.now };
  }
}
