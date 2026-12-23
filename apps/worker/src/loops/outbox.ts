import { NOTIFY_ACCOUNT, NOTIFY_PUSH, NOTIFY_STATEMENT, PAYMENT_SENT_TOPIC, RECON_RUN_TOPIC } from "@settle/application";
import { claimBatch, complete, defer, fail, type OutboxMessage } from "@settle/persistence";
import { addressWatch, ADDRESS_WATCH_MAX_ATTEMPTS } from "../handlers/addressWatch.js";
import { depositHint, DEPOSIT_HINT_MAX_ATTEMPTS } from "../handlers/depositHint.js";
import { notifyAccount } from "../handlers/notifyAccount.js";
import { notifyCashout } from "../handlers/notifyCashout.js";
import { notifyCompliance } from "../handlers/notifyCompliance.js";
import { notifyPaymentReceived, NOTIFY_MAX_ATTEMPTS } from "../handlers/notifyPaymentReceived.js";
import { notifyPaymentSent } from "../handlers/notifyPaymentSent.js";
import { notifyPush } from "../handlers/notifyPush.js";
import { notifyRequestReceived } from "../handlers/notifyRequestReceived.js";
import { notifyStatement, statementTimedOut, statementMaxAttempts, statementRetryInMs, STATEMENT_MAX_ATTEMPTS } from "../handlers/notifyStatement.js";
import { notifySecurity, notifySecurityDead, securityMaxAttempts } from "../handlers/notifySecurity.js";
import { payoutFund, payoutFundDead, PAYOUT_FUND_MAX_ATTEMPTS } from "../handlers/payoutFund.js";
import { payoutInitiate, payoutInitiateDead, PAYOUT_INITIATE_MAX_ATTEMPTS } from "../handlers/payoutInitiate.js";
import { payoutTrack, PAYOUT_TRACK_MAX_ATTEMPTS } from "../handlers/payoutTrack.js";
import { reconRun, RECON_RUN_MAX_ATTEMPTS } from "../handlers/reconRun.js";
import { transferSend, transferSendDead, TRANSFER_SEND_MAX_ATTEMPTS } from "../handlers/transferSend.js";
import { walletProvision, walletProvisionDead, WALLET_PROVISION_MAX_ATTEMPTS } from "../handlers/walletProvision.js";
import { errorName } from "../log.js";
import { HandlerTimeout, withTimeout } from "../timeout.js";
import { DEFAULTS, type Action, type WorkerDeps } from "../types.js";

type Route = {
  handle: (deps: WorkerDeps, msg: OutboxMessage) => Promise<Action>;
  maxAttempts: number;
  /** A per-message budget, where one topic carries messages of different urgency (used when the handler throws or times out). */
  maxAttemptsOf?: (msg: OutboxMessage, now: Date) => number;
  /** This topic's own pace after a handler threw or timed out; the outbox's backoff when unset. */
  retryInMsOf?: (msg: OutboxMessage, now: Date) => number | undefined;
  /** Decides instead of a plain retry when the handler ran out of time (it may still be running). */
  onTimeout?: (deps: WorkerDeps, msg: OutboxMessage) => Action;
  /** Runs once the message is dead-lettered (whether its handler failed, threw or timed out on the last attempt). */
  onDead?: (deps: WorkerDeps, msg: OutboxMessage) => Promise<void>;
};

const ROUTES: Record<string, Route> = {
  "deposit.hint": { handle: depositHint, maxAttempts: DEPOSIT_HINT_MAX_ATTEMPTS },
  "wallet.provision": { handle: walletProvision, maxAttempts: WALLET_PROVISION_MAX_ATTEMPTS, onDead: walletProvisionDead },
  "address.watch": { handle: addressWatch, maxAttempts: ADDRESS_WATCH_MAX_ATTEMPTS },
  "notify.payment_received": { handle: notifyPaymentReceived, maxAttempts: NOTIFY_MAX_ATTEMPTS },
  // The sender's copy of a send that arrived, and mail about the account itself: email only.
  [PAYMENT_SENT_TOPIC]: { handle: notifyPaymentSent, maxAttempts: NOTIFY_MAX_ATTEMPTS },
  [NOTIFY_ACCOUNT]: { handle: notifyAccount, maxAttempts: NOTIFY_MAX_ATTEMPTS },
  "payout.initiate": { handle: payoutInitiate, maxAttempts: PAYOUT_INITIATE_MAX_ATTEMPTS, onDead: payoutInitiateDead },
  // A dead fund job never touches money: `funding` is left to the stale sweep; a payout still
  // `initiated` (nothing was committed or sent) alerts a person once.
  "payout.fund": { handle: payoutFund, maxAttempts: PAYOUT_FUND_MAX_ATTEMPTS, onDead: payoutFundDead },
  "payout.track": { handle: payoutTrack, maxAttempts: PAYOUT_TRACK_MAX_ATTEMPTS },
  "notify.cashout": { handle: notifyCashout, maxAttempts: NOTIFY_MAX_ATTEMPTS },
  "notify.request_received": { handle: notifyRequestReceived, maxAttempts: NOTIFY_MAX_ATTEMPTS },
  // Security notices (a withdrawal address was added; a recovery changed, completed or was stopped): one message
  // per channel, email and SMS.
  // The recovery notices retry for hours and alert a person when they die; see SECURITY_RECOVERY_MAX_ATTEMPTS.
  "notify.security": { handle: notifySecurity, maxAttempts: NOTIFY_MAX_ATTEMPTS, maxAttemptsOf: securityMaxAttempts, onDead: notifySecurityDead },
  // Limits and verification mail (identity verified, limit reached, a check waiting on a person): email only.
  "notify.compliance": { handle: notifyCompliance, maxAttempts: NOTIFY_MAX_ATTEMPTS },
  // Browser push, extra to the emails: claimed by its own loop, and a dead one is only logged.
  [NOTIFY_PUSH]: { handle: notifyPush, maxAttempts: NOTIFY_MAX_ATTEMPTS },
  // The monthly statement's email, claimed by its own loop: a month's worth never delays a money job or a notice.
  [NOTIFY_STATEMENT]: { handle: notifyStatement, maxAttempts: STATEMENT_MAX_ATTEMPTS, maxAttemptsOf: statementMaxAttempts, retryInMsOf: statementRetryInMs, onTimeout: statementTimedOut },
  // Never retried (P4 D4): a dead send still `reserved` alerts a person once; `sending` is left to the stale sweep.
  "transfer.send": { handle: transferSend, maxAttempts: TRANSFER_SEND_MAX_ATTEMPTS, onDead: transferSendDead },
  // "Run now" (D5): only records a requested run; the recon loop starts it within one tick (30 s).
  [RECON_RUN_TOPIC]: { handle: reconRun, maxAttempts: RECON_RUN_MAX_ATTEMPTS },
};

/**
 * A message key as logged: deposit hints are keyed by transaction hash, and a send's hash must never be logged
 * whole, so every long hex run is shortened to its first and last characters.
 */
export const loggableKey = (key: string): string => key.replace(/0x[0-9a-f]{20,}/gi, (m) => `${m.slice(0, 6)}…${m.slice(-4)}`);

/** Errors may echo user or provider data: only the class name is stored, for every topic. */
const describe = (e: unknown): string => `handler threw ${errorName(e)}`;

/**
 * Ids whose handler has not settled yet, including handlers abandoned by a timeout (they cannot be
 * cancelled). A message re-claimed while its old handler still runs is deferred, never run twice at once.
 */
const inFlight = new Set<string>();

async function handle(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const route = ROUTES[msg.topic];
  // Never drop an unknown message: dead-letter it on the spot so it is visible.
  if (!route) return { do: "fail", error: `unknown topic ${msg.topic.slice(0, 100)}`, maxAttempts: 1 };
  try {
    const work = route.handle(deps, msg);
    inFlight.add(msg.id);
    const forget = (): void => void inFlight.delete(msg.id);
    work.then(forget, forget);
    return await withTimeout(work, deps.handlerTimeoutMs ?? DEFAULTS.handlerTimeoutMs);
  } catch (e) {
    if (e instanceof HandlerTimeout && route.onTimeout) return route.onTimeout(deps, msg);
    const now = deps.clock.now();
    const retryInMs = route.retryInMsOf?.(msg, now);
    return { do: "fail", error: describe(e), maxAttempts: route.maxAttemptsOf?.(msg, now) ?? route.maxAttempts, ...(retryInMs === undefined ? {} : { retryInMs }) };
  }
}

/**
 * Claims one batch and handles it sequentially. Returns how many messages were handled.
 * `shouldStop` is checked between messages: the rest of a claimed batch is released
 * (deferred, no attempt counted) rather than left holding its lease. `lane` limits which topics are claimed.
 */
export async function runOutboxOnce(
  deps: WorkerDeps,
  shouldStop: () => boolean = () => false,
  lane: { only?: string[]; except?: string[] } = {},
): Promise<number> {
  const leaseMs = deps.leaseMs ?? DEFAULTS.leaseMs;
  const handlerMs = deps.handlerTimeoutMs ?? DEFAULTS.handlerTimeoutMs;
  const claimStarted = performance.now(); // before the claim: the lease started no earlier than this
  const batch = await claimBatch(deps.db, {
    limit: deps.batchLimit ?? DEFAULTS.batchLimit,
    leaseMs,
    workerId: deps.workerId,
    ...lane,
  });
  let handled = 0;
  for (const msg of batch) {
    // Release, without counting an attempt, anything we must not start: shutting down; the lease
    // might expire before the handler's own timeout does; or an earlier handler for it is still running.
    const leaseTooSpent = performance.now() - claimStarted > leaseMs - handlerMs;
    const stillRunning = inFlight.has(msg.id);
    if (shouldStop() || leaseTooSpent || stillRunning) {
      if (stillRunning) deps.log.warn("outbox.deferred_in_flight", { messageId: msg.id, kind: msg.topic });
      await defer(deps.db, msg.id, 1_000, deps.workerId);
      continue;
    }
    const action = await handle(deps, msg);
    if (action.do === "complete") await complete(deps.db, msg.id, deps.workerId);
    else if (action.do === "defer") await defer(deps.db, msg.id, action.delayMs, deps.workerId);
    else if ((await fail(deps.db, msg.id, action.error, { maxAttempts: action.maxAttempts, workerId: deps.workerId, retryInMs: action.retryInMs })) === "dead") {
      deps.log.warn("outbox.dead_letter", { topic: msg.topic, key: loggableKey(msg.key) });
      try {
        await ROUTES[msg.topic]?.onDead?.(deps, msg);
      } catch (e) {
        deps.log.error("outbox.on_dead", { topic: msg.topic, outcome: "error", errorName: errorName(e) }, e);
      }
    }
    deps.log.info("outbox", { topic: msg.topic, key: loggableKey(msg.key), outcome: action.do });
    handled++;
  }
  return handled;
}
