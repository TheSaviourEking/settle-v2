import { sendTransfer, sendTransferDead } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";

/**
 * D4: the wallet call is never repeated. A run that fails, throws or times out is dead at once: a transfer still
 * `reserved` is flagged for a person (`sendTransferDead`); a `sending` one is left to the stale sweep.
 */
export const TRANSFER_SEND_MAX_ATTEMPTS = 1;

/** The transfer id of a transfer.send message, or undefined if the payload is malformed. */
export const transferIdOf = (msg: OutboxMessage): string | undefined => {
  const p = msg.payload;
  const id = typeof p === "object" && p !== null ? (p as Record<string, unknown>)["transferId"] : undefined;
  return typeof id === "string" && id !== "" ? id : undefined;
};

export async function transferSend(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const transferId = transferIdOf(msg);
  if (transferId === undefined) return failWith("malformed transfer.send payload", 1);
  const step = await sendTransfer(deps, transferId);
  if (step.do === "defer") return { do: "defer", delayMs: step.ms };
  if (step.do === "retry") return failWith(step.reason, TRANSFER_SEND_MAX_ATTEMPTS);
  return complete;
}

export async function transferSendDead(deps: WorkerDeps, msg: OutboxMessage): Promise<void> {
  const transferId = transferIdOf(msg);
  if (transferId !== undefined) await sendTransferDead(deps, transferId);
}
