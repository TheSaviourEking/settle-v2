import { completeRecovery, settleCheck } from "@settle/application";
import { normalizeAddress, TestChainBalanceBody, TestConfirmBody, TestEmitBody, TestFlagsBody, TestFrozenBody, TestKycDecideBody, TestKycDocumentResultBody, TestKycIdentityBody, TestRipenBody, TestScreeningBlockBody, TestScreeningPersonBody, TestTierBody, usd } from "@settle/contracts";
import { Hono } from "hono";
import { ApiError, parseJson, unwrap } from "../middleware/errors.js";
import { ipOf } from "../middleware/rateLimit.js";
import { quiet } from "../log.js";
import type { AppDeps, AppEnv, Fakes } from "../types.js";


/** Test-only. app.ts registers this only when PROVIDERS=fake and SETTLE_ENV !== "production". */
export function testRoutes(fakes: Fakes, deps: Pick<AppDeps, "env" | "uow" | "clock" | "logger" | "notMeTokenSecret">): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.post("/_test/chain/emit", async (c) => {
    const body = await parseJson(c, TestEmitBody);
    const t = await fakes.chain.emit({ to: normalizeAddress("base", body.to), amount: usd(BigInt(body.amount)) });
    return c.json({ txHash: t.txHash, blockNumber: t.blockNumber.toString() });
  });

  app.post("/_test/chain/confirm", async (c) => {
    const body = await parseJson(c, TestConfirmBody);
    try {
      await fakes.chain.confirm(body.txHash, body.n);
    } catch {
      throw new ApiError("NOT_FOUND", "Unknown transaction");
    }
    return c.json({ confirmed: true as const });
  });

  /**
   * Pins an address's balance on the fake chain (`setBalance`), over the balance the fake derives from its recorded
   * transfers, so a reconciliation run reads a wallet as short or over.
   */
  app.post("/_test/chain/balance", async (c) => {
    const body = await parseJson(c, TestChainBalanceBody);
    await fakes.chain.setBalance(body.chain, normalizeAddress(body.chain, body.address), body.asset, usd(BigInt(body.amount)));
    return c.json({ set: true as const });
  });

  /** Overrides feature flags on the fake surface only: an overlay in the fake store, never a `config_versions` row. */
  app.post("/_test/config/flags", async (c) => {
    const body = await parseJson(c, TestFlagsBody);
    const patch = {
      ...(body.payoutsPaused !== undefined ? { payoutsPaused: body.payoutsPaused } : {}),
      ...(body.offrampFromAccount !== undefined ? { offrampFromAccount: body.offrampFromAccount } : {}),
      ...(body.sendsPaused !== undefined ? { sendsPaused: body.sendsPaused } : {}),
      ...(body.withdrawalsEnabled !== undefined ? { withdrawalsEnabled: body.withdrawalsEnabled } : {}),
      ...(body.tier2Enabled !== undefined ? { tier2Enabled: body.tier2Enabled } : {}),
      ...(body.tier3Enabled !== undefined ? { tier3Enabled: body.tier3Enabled } : {}),
      ...(body.recoveryEnabled !== undefined ? { recoveryEnabled: body.recoveryEnabled } : {}),
    };
    return c.json({ overlay: await fakes.flags.set(patch) });
  });

  /** From now on the fake screening provider answers blocked for this address. */
  app.post("/_test/screening/block", async (c) => {
    const body = await parseJson(c, TestScreeningBlockBody);
    await fakes.screening.block(body.address);
    return c.json({ blocked: true as const });
  });

  /** How a person with this last name screens from now on; `clear` undoes a flag. */
  app.post("/_test/screening/person", async (c) => {
    const body = await parseJson(c, TestScreeningPersonBody);
    if (body.result === "clear") await fakes.screening.unflagPerson(body.lastName);
    else await fakes.screening.flagPerson(body.lastName, body.result);
    return c.json({ result: body.result });
  });

  /** The identity a fake BVN or NIN lookup returns from now on. */
  app.post("/_test/kyc/identity", async (c) => {
    const body = await parseJson(c, TestKycIdentityBody);
    // Without `dob`, the fake's default date of birth: a NIN and a BVN set with one name are one person.
    await fakes.kyc.setIdentity(body.kind, body.number, body.name, body.dob);
    return c.json({ set: true as const });
  });

  /** What the next read of this document check returns. */
  app.post("/_test/kyc/document-result", async (c) => {
    const body = await parseJson(c, TestKycDocumentResultBody);
    await fakes.kyc.setDocumentResult(body.providerRef, body.status, body.name ?? null);
    return c.json({ status: body.status });
  });

  /**
   * A person's decision on a check: the same `settleCheck` as `ops kyc:decide`, audited with actor `test` (pre-flight
   * C14). Approving a recovery document completes the recovery, as the worker and ops do.
   */
  app.post("/_test/kyc/decide", async (c) => {
    const body = await parseJson(c, TestKycDecideBody);
    const log = deps.logger ?? quiet;
    const completeOne = (attemptId: string) => completeRecovery({ uow: deps.uow, clock: deps.clock, log, notMeTokenSecret: deps.notMeTokenSecret }, attemptId);
    const settled = await settleCheck({ uow: deps.uow, clock: deps.clock, log, completeRecovery: completeOne }, body.checkId, body.decision, { actor: "test", note: null });
    return c.json(unwrap(settled));
  });

  /** Sets `users.tier` for a username (tier 2 unlocks sends and withdrawals in tests). */
  app.post("/_test/users/tier", async (c) => {
    const body = await parseJson(c, TestTierBody);
    if (!(await fakes.users.setTier(body.username, body.tier))) throw new ApiError("NOT_FOUND", "Unknown user");
    return c.json({ tier: body.tier });
  });

  /**
   * Freezes a user by username, through the same `setFrozen` as "It wasn't me" (pre-flight C14). There is no
   * unfreeze route: the app role cannot clear `frozen_at` (only ops can), so a test freezes a fresh user and
   * leaves it frozen.
   */
  app.post("/_test/users/frozen", async (c) => {
    const body = await parseJson(c, TestFrozenBody);
    const userId = await fakes.users.idOf(body.username);
    if (userId === null) throw new ApiError("NOT_FOUND", "Unknown user");
    await deps.uow.run((r) => r.accounts.setFrozen(userId, deps.clock.now()));
    return c.body(null, 204);
  });

  /** Ends a saved withdrawal address's cooling-off now, so e2e tests need not wait 24 hours. */
  app.post("/_test/withdraw-addresses/ripen", async (c) => {
    const body = await parseJson(c, TestRipenBody);
    if (!(await fakes.users.ripenWithdrawAddress(body.username, body.address))) throw new ApiError("NOT_FOUND", "No such saved address");
    return c.json({ ripe: true as const });
  });

  /** What the worker's fake push sender was handed: e2e gives it to the browser's service worker itself. */
  app.get("/_test/pushes", async (c) => c.json({ pushes: await fakes.push.sent() }));

  app.get("/_test/last-code", async (c) => {
    const contact = c.req.query("contact")?.trim();
    if (!contact) throw new ApiError("VALIDATION", "contact is required");
    const code = await fakes.notifier.lastCode(contact.includes("@") ? contact.toLowerCase() : contact);
    if (!code) throw new ApiError("NOT_FOUND", "No code sent");
    return c.json({ code });
  });

  /** The bucket the rate limiter would use for this request: run it on staging after every Caddy change (ADR 0008). */
  app.get("/_debug/ip", (c) => c.json({ bucket: ipOf(c, deps) }));

  return app;
}
