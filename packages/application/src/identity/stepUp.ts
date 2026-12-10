import { ok, rejected, type Outcome } from "@settle/contracts";
import type { Repos, StepUpKey } from "@settle/ports";
import { CODE_TTL_MS, type IdentityDeps } from "./codes.js";
import { hexEqual, stepUpHmac } from "./crypto.js";

const MIN = 60_000;
const CODE_RE = /^\d{6}$/;

/**
 * Proof that a step-up code was entered correctly for one user, purpose and subject (`key`). The only
 * way to get one is `verifyStepUpCode`, so `consumeStepUp` can never be reached with a guess.
 */
declare const verified: unique symbol;
export type StepUpProof = { readonly codeId: string; readonly key: Readonly<StepUpKey>; readonly [verified]: true };

/** Sends a fresh code to the account's own contact (never one supplied by the caller). */
export async function requestStepUp(
  deps: IdentityDeps,
  i: StepUpKey,
): Promise<Outcome<{ sent: true }>> {
  const now = deps.clock.now();
  const code = deps.random.digits(6);
  const bucket = `stepup:user:${i.userId}`;

  // The limit check and the code insert share one transaction: a rejected request stores nothing.
  const issued = await deps.uow.run(async (r) => {
    const contact = await r.accounts.contactOf(i.userId);
    if (!contact) return "no_contact" as const;
    if (!(await r.identity.consumeRate([{ bucket, limit: 3, windowMs: 15 * MIN }], now))) return "limited" as const;
    const id = await r.identity.insertStepUp({
      ...i,
      codeHmac: stepUpHmac(deps.pepper, i, code),
      expiresAt: new Date(now.getTime() + CODE_TTL_MS),
      now,
    });
    return { id, contact };
  });
  if (issued === "no_contact") return rejected("NOT_FOUND", "There is no email or phone on this account to send a code to.");
  if (issued === "limited") return rejected("RATE_LIMITED", "Too many code requests. Nothing was changed. Try again later.");

  const { contact } = issued;
  const sent = await deps.notifier.send({
    channel: contact.kind === "email" ? "email" : "sms",
    to: contact.value,
    template: "step_up_code",
    data: { code },
  });
  if (sent.kind === "ok") return ok({ sent: true });
  // A code nobody received must not stay usable, and an outage must not lock the person out.
  await deps.uow.run(async (r) => {
    await r.identity.consumeStepUpCode(issued.id, deps.clock.now());
    await r.identity.refundRate(bucket, now);
  });
  return rejected("PROVIDER_UNAVAILABLE", sent.kind === "rejected" ? `${sent.code}: ${sent.message}` : `unknown: ${sent.evidence}`);
}

/**
 * Step 1 of 2 for the caller's confirm flow. Checks the code in its OWN transaction and does not
 * consume it. A wrong guess spends one attempt, committed even if the caller later rolls back; a
 * correct code spends none, so a later refusal (limits, balance) never uses up the person's attempts.
 *
 *   const proof = unwrap(await verifyStepUpCode(deps, { userId, purpose, subjectId, code }));
 *   await uow.run(async (r) => {
 *     unwrap(await consumeStepUp(r, proof, { userId, purpose, subjectId }, now)); // atomic with the reserve below
 *     ...reserve / write the cash-out...
 *   });
 *
 * Errors: CODE_INVALID (wrong, reused, wrong subject, out of attempts) or CODE_EXPIRED.
 */
export async function verifyStepUpCode(
  deps: Pick<IdentityDeps, "uow" | "clock" | "pepper">,
  i: StepUpKey & { code: string },
): Promise<Outcome<StepUpProof>> {
  const code = i.code.trim();
  if (!CODE_RE.test(code)) return rejected("CODE_INVALID", "Invalid code");
  // Returning (not throwing) keeps the attempt count committed.
  return deps.uow.run(async (r): Promise<Outcome<StepUpProof>> => {
    const a = await r.identity.takeStepUpAttempt(i, deps.clock.now());
    if (a.status === "expired") return rejected("CODE_EXPIRED", "Code expired");
    if (a.status !== "attempt") return rejected("CODE_INVALID", "Invalid code");
    if (!hexEqual(a.codeHmac, stepUpHmac(deps.pepper, i, code))) return rejected("CODE_INVALID", "Invalid code");
    // Taking then returning the attempt (rather than not taking it) keeps the row lock, so a guess racing this one is still counted.
    await r.identity.returnStepUpAttempt(a.codeId);
    return ok({ codeId: a.codeId, key: { userId: i.userId, purpose: i.purpose, subjectId: i.subjectId } } as StepUpProof);
  });
}

/**
 * Step 2 of 2: call INSIDE the caller's transaction, with the repos of that transaction. Marks the
 * verified code used, so it commits or rolls back together with the cash-out. A second use (or a code
 * that expired between the two steps) is CODE_INVALID, so one code can never fund two cash-outs.
 * `expected` is what the caller is about to authorise: a proof verified for any other user, purpose or
 * subject is CODE_INVALID and the code is left unused.
 */
export async function consumeStepUp(r: Repos, proof: StepUpProof, expected: StepUpKey, now: Date): Promise<Outcome<void>> {
  const k = proof.key;
  if (k.userId !== expected.userId || k.purpose !== expected.purpose || k.subjectId !== expected.subjectId) {
    return rejected("CODE_INVALID", "Invalid code");
  }
  return (await r.identity.consumeStepUpCode(proof.codeId, now)) ? ok(undefined) : rejected("CODE_INVALID", "Invalid code");
}
