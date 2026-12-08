import { parseUsd } from "@settle/contracts";
import { depositEntry, holder, userAvailable } from "@settle/domain";
import { randomBytes } from "node:crypto";
import type { Api, User } from "./harness.js";
import { freshIp, json } from "./harness.js";

/** The limits, risk settings (with the Phase 4 keys) and flags the money routes read. Tests seed them: every table is truncated per test. */
export async function seedMoneyConfig(api: Api): Promise<void> {
  const rows = [
    ["fee_schedule", { cashoutFeeBps: 80 }],
    ["limit_tiers", { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } }],
    ["risk_settings", { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 }],
    ["feature_flags", { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true }],
  ] as const;
  for (const [kind, value] of rows) {
    await api.t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason) values (${kind}, 1, ${api.t.owner.json(value)}, '1970-01-01', 'seed', 'x') on conflict do nothing`;
  }
}

/** Credits the user's available balance through the ledger, as a confirmed deposit would. */
export async function fund(api: Api, userId: string, dollars: string): Promise<void> {
  await api.composed.services.uow.run(async (r) => {
    await r.ledger.ensureAccount(userAvailable(userId), "user_available");
    await r.ledger.ensureAccount(holder("fake", "acct", "USDC"), "holder");
    await r.ledger.post(
      depositEntry({ userId, provider: "fake", providerAccountId: "acct", asset: "USDC", chain: "base", txHash: `0x${randomBytes(32).toString("hex")}`, logIndex: 0, amount: parseUsd(dollars) }),
    );
  });
}

/** The step-up code the user would read for `purpose` and `subjectId` (a quote id, or a pending address id). */
export async function stepUpCode(api: Api, user: User, purpose: "send" | "withdraw" | "add_withdraw_address", subjectId: string): Promise<string> {
  const res = await api.call("POST", "/v1/step-up/code", { cookie: user.token, json: { purpose, subjectId }, ip: freshIp() });
  if (res.status !== 200) throw new Error(`step-up failed ${res.status} ${JSON.stringify(await json(res))}`);
  const code = await api.composed.services.fakes?.notifier.lastCode(user.email);
  if (!code) throw new Error("no step-up code");
  return code;
}
