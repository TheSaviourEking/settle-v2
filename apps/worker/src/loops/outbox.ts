import { claimBatch, complete, defer, fail, type OutboxMessage } from "@settle/persistence";
import { depositHint, DEPOSIT_HINT_MAX_ATTEMPTS } from "../handlers/depositHint.js";
import { notifyPaymentReceived, NOTIFY_MAX_ATTEMPTS } from "../handlers/notifyPaymentReceived.js";
import { walletProvision, WALLET_PROVISION_MAX_ATTEMPTS } from "../handlers/walletProvision.js";
import { errorName } from "../log.js";
import { DEFAULTS, type Action, type WorkerDeps } from "../types.js";

type Route = { handle: (deps: WorkerDeps, msg: OutboxMessage) => Promise<Action>; maxAttempts: number };

const ROUTES: Record<string, Route> = {
  "deposit.hint": { handle: depositHint, maxAttempts: DEPOSIT_HINT_MAX_ATTEMPTS },
  "wallet.provision": { handle: walletProvision, maxAttempts: WALLET_PROVISION_MAX_ATTEMPTS },
  "notify.payment_received": { handle: notifyPaymentReceived, maxAttempts: NOTIFY_MAX_ATTEMPTS },
};

class HandlerTimeout extends Error {
  constructor() {
    super("handler timed out");
    this.name = "HandlerTimeout";
  }
}

/** Rejects after `ms`. The handler itself cannot be cancelled; it is idempotent, so a late finish is harmless. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HandlerTimeout()), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Errors may echo user or provider data: only their class name is stored, plus a bounded message for non-notify topics. */
function describe(topic: string, e: unknown): string {
  if (topic === "notify.payment_received" || !(e instanceof Error)) return `handler threw ${errorName(e)}`;
  return `${e.name}: ${e.message}`.slice(0, 300);
}

async function handle(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const route = ROUTES[msg.topic];
  // Never drop an unknown message: dead-letter it on the spot so it is visible.
  if (!route) return { do: "fail", error: `unknown topic ${msg.topic.slice(0, 100)}`, maxAttempts: 1 };
  try {
    return await withTimeout(route.handle(deps, msg), deps.handlerTimeoutMs ?? DEFAULTS.handlerTimeoutMs);
  } catch (e) {
    return { do: "fail", error: describe(msg.topic, e), maxAttempts: route.maxAttempts };
  }
}

/**
 * Claims one batch and handles it sequentially. Returns how many messages were handled.
 * `shouldStop` is checked between messages: the rest of a claimed batch is released
 * (deferred, no attempt counted) rather than left holding its lease.
 */
export async function runOutboxOnce(deps: WorkerDeps, shouldStop: () => boolean = () => false): Promise<number> {
  const batch = await claimBatch(deps.db, {
    limit: deps.batchLimit ?? DEFAULTS.batchLimit,
    leaseMs: deps.leaseMs ?? DEFAULTS.leaseMs,
    workerId: deps.workerId,
  });
  let handled = 0;
  for (const msg of batch) {
    if (shouldStop()) {
      await defer(deps.db, msg.id, 1_000);
      continue;
    }
    const action = await handle(deps, msg);
    if (action.do === "complete") await complete(deps.db, msg.id);
    else if (action.do === "defer") await defer(deps.db, msg.id, action.delayMs);
    else await fail(deps.db, msg.id, action.error, { maxAttempts: action.maxAttempts });
    deps.log("outbox", { topic: msg.topic, key: msg.key, outcome: action.do });
    handled++;
  }
  return handled;
}
