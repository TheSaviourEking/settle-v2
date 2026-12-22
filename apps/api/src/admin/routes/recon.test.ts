import { proposeAdjustment, RECON_RUN_TOPIC } from "@settle/application";
import { newId, usd } from "@settle/contracts";
import { holder, userAvailable } from "@settle/domain";
import { describe, expect, it } from "vitest";
import { CONSOLE_NOW as NOW, useConsole } from "../../testing/console.js";

const k = useConsole();
const { api } = k;
const DAY = 86_400_000;
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const HOLDER = holder("fake", "acct-ada", "USDC");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const body = async (res: Response): Promise<any> => res.json();
const audits = () => api.t.owner<{ action: string; admin_id: string | null; category: string | null }[]>`
  select action, admin_id, category from ops_audit where action not like 'admin:%' order by at, id`;

async function seedAda(): Promise<void> {
  await api.t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada Obi', 'ready', 2)`;
  await api.t.uow.run(async (r) => {
    await r.ledger.ensureAccount(userAvailable(ADA), "user_available");
    await r.ledger.ensureAccount(HOLDER, "holder");
  });
}

/** A case a scheduled run opened on Ada's holder: its serial. */
/** A case on `subjectKey` (by default a key unique to the run, so two cases never merge). */
async function openCase(kind: "wallet_shortfall" | "wallet_surplus", severity: "critical" | "warn", subjectKey?: string): Promise<string> {
  const runId = newId();
  return api.t.uow.run(async (r) => {
    await r.recon.startRun({ id: runId, label: "REC-1210-1000", trigger: "scheduled", requestedBy: null, startedAt: NOW, staleBefore: new Date(NOW.getTime() - DAY) });
    const c = await r.recon.openOrUpdateCase({ kind, subjectKey: subjectKey ?? `${HOLDER}:${runId}`, userId: ADA, severity, amount: 5_000_000n, ledger: 0n, chain: 5_000_000n, runId, at: NOW });
    await r.recon.finishRun(runId, { status: "completed", finishedAt: NOW, blockNumber: 1n, walletsChecked: 1, walletsUnchecked: 0, found: 1, opened: 1, errorCode: null, ledgerTotal: null, chainTotal: null });
    return c.serial;
  });
}

describe("console reconciliation", () => {
  it("run now while a run is running or requested is RECON_RUNNING", async () => {
    const ops = await k.signedIn("operations");
    await api.t.adminUow.run((r) => r.recon.requestRun({ id: newId(), requestedBy: ops.id, at: NOW }));
    const res = await k.call("POST", "/v1/recon/run", ops.token, { reason: "After the provider outage" });
    expect(res.status).toBe(409);
    expect((await body(res)).error.code).toBe("RECON_RUNNING");
    expect(await api.t.owner`select 1 from outbox`).toHaveLength(0);
  });

  it("run now enqueues recon.run and answers its runId", async () => {
    const ops = await k.signedIn("operations");
    const res = await k.call("POST", "/v1/recon/run", ops.token, { reason: "After the provider outage" });
    expect(res.status).toBe(200);
    const { runId } = await body(res);
    expect(await api.t.owner`select topic, payload from outbox`).toEqual([{ topic: RECON_RUN_TOPIC, payload: { runId, requestedBy: ops.id } }]);
    expect(await audits()).toEqual([{ action: "recon:run", admin_id: ops.id, category: "REC" }]);
  });

  it("escalating a critical case logs recon.case_escalated at error level; a warn case logs it at info", async () => {
    await seedAda();
    const critical = await openCase("wallet_shortfall", "critical");
    const warn = await openCase("wallet_shortfall", "warn");
    const support = await k.signedIn("support");
    for (const serial of [critical, warn]) expect((await k.call("POST", `/v1/recon/cases/${serial}/escalate`, support.token, { reason: "Needs the founder" })).status).toBe(200);
    expect(k.logged.filter((l) => l["event"] === "recon.case_escalated").map((l) => [l["level"], l["serial"]])).toEqual([["error", critical], ["info", warn]]);
  });

  it("support can escalate but not resolve", async () => {
    await seedAda();
    const serial = await openCase("wallet_shortfall", "warn");
    const support = await k.signedIn("support");
    const resolve = await k.call("POST", `/v1/recon/cases/${serial}/resolve`, support.token, { reason: "Explained" });
    expect(resolve.status).toBe(403);
    expect((await body(resolve)).error).toMatchObject({ code: "ADMIN_FORBIDDEN", detail: { permission: "recon.resolve" } });
    // Escalating takes no passkey check: past the sudo window it still works.
    k.clock.advance(6 * 60_000);
    expect((await k.call("POST", `/v1/recon/cases/${serial}/escalate`, support.token, { reason: "Needs the founder" })).status).toBe(200);
    const ops = await k.signedIn("operations");
    expect((await k.call("POST", `/v1/recon/cases/${serial}/resolve`, ops.token, { reason: "Explained by a late deposit" })).status).toBe(200);
    expect((await body(await k.call("POST", `/v1/recon/cases/${serial}/resolve`, ops.token, { reason: "Again" }))).error.code).toBe("RECON_CASE_RESOLVED");
    expect((await audits()).map((a) => a.action)).toEqual(["recon:escalate", "recon:resolve"]);
  });
});

describe("console adjustments", () => {
  it("a maker proposes by username, another admin approves, and the approved one is reversed from its page", async () => {
    await seedAda();
    const maker = await k.signedIn("operations");
    const checker = await k.signedIn("operations");
    const proposed = await k.call("POST", "/v1/adjustments", maker.token, { spec: { template: "credit_user", username: "ada", holderKey: HOLDER, amount: "5000000" }, reason: "Missed deposit" });
    expect(proposed.status).toBe(200);
    const { serial } = await body(proposed);
    expect((await body(await k.call("POST", `/v1/adjustments/${serial}/approve`, maker.token, { reason: "Checked" }))).error.code).toBe("ADJUSTMENT_SAME_ADMIN");
    const approved = await k.call("POST", `/v1/adjustments/${serial}/approve`, checker.token, { reason: "Checked the statement" });
    expect(approved.status).toBe(200);
    expect(await body(approved)).toMatchObject({ status: "approved", entryId: expect.any(String) });
    expect(await api.t.uow.run((r) => r.ledger.balance(userAvailable(ADA)))).toBe(usd(5_000_000n));

    // Ruling #4: reverse is a proposal naming the approved adjustment.
    const reverse = await body(await k.call("POST", "/v1/adjustments", maker.token, { spec: { template: "reverse", of: serial.toLowerCase() }, reason: "Posted twice" }));
    expect((await body(await k.call("POST", `/v1/adjustments/${reverse.serial}/approve`, checker.token, { reason: "Checked" }))).status).toBe("approved");
    expect(await api.t.uow.run((r) => r.ledger.balance(userAvailable(ADA)))).toBe(usd(0n));
    expect((await body(await k.call("POST", "/v1/adjustments", maker.token, { spec: { template: "credit_user", username: "nobody", holderKey: HOLDER, amount: "1" }, reason: "x" }))).error.code).toBe("NOT_FOUND");
  });

  it("suspense_to_user is proposed from a wallet_surplus case and approving it resolves the case", async () => {
    await seedAda();
    // A wallet case is about its holder: a Hold the surplus names that holder.
    const serial = await openCase("wallet_surplus", "warn", HOLDER);
    const maker = await k.signedIn("operations");
    const checker = await k.signedIn("owner");
    // The surplus is parked in suspense first: approved, it leaves the case open.
    const surplus = await body(await k.call("POST", "/v1/adjustments", maker.token, { spec: { template: "holder_surplus", holderKey: HOLDER, amount: "5000000" }, reconCaseSerial: serial, reason: "Unattributed deposit" }));
    expect((await body(await k.call("POST", `/v1/adjustments/${surplus.serial}/approve`, checker.token, { reason: "Matches the chain" }))).status).toBe("approved");
    expect((await api.t.owner<{ status: string }[]>`select status from recon_cases where serial = ${serial}`)[0]?.status).toBe("open");
    expect((await body(await k.call("GET", `/v1/recon/cases/${serial}`, maker.token))).suspenseHeld).toBe("5000000");
    // One cent more than suspense holds is refused.
    expect((await body(await k.call("POST", "/v1/adjustments", maker.token, { spec: { template: "suspense_to_user", username: "ada", amount: "5010000" }, reconCaseSerial: serial, reason: "Attributed to her deposit" }))).error.code).toBe("ADJUSTMENT_INSUFFICIENT");
    const proposed = await body(await k.call("POST", "/v1/adjustments", maker.token, { spec: { template: "suspense_to_user", username: "ada", amount: "5000000" }, reconCaseSerial: serial.toLowerCase(), reason: "Attributed to her deposit" }));
    expect(proposed.serial).toMatch(/^ADJ-/);
    expect((await body(await k.call("POST", `/v1/adjustments/${proposed.serial}/approve`, checker.token, { reason: "Matches the chain" }))).status).toBe("approved");
    expect((await api.t.owner<{ status: string }[]>`select status from recon_cases where serial = ${serial}`)[0]?.status).toBe("resolved");
  });

  it("reject is the checker's, cancel the maker's own", async () => {
    await seedAda();
    const maker = await k.signedIn("operations");
    const checker = await k.signedIn("operations");
    const spec = { template: "credit_user" as const, userId: ADA, holderKey: HOLDER, amount: usd(1_000_000n) };
    const actor = (id: string) => ({ adminId: id, role: "operations" as const, name: "x", sessionId: "s", requestId: "r", auth: "passkey:platform", sudoUntil: new Date(k.clock.now().getTime() + 300_000) });
    const one = await proposeAdjustment({ uow: api.t.adminUow, clock: k.clock }, actor(maker.id), { spec, reason: "Missed deposit" });
    const two = await proposeAdjustment({ uow: api.t.adminUow, clock: k.clock }, actor(maker.id), { spec, reason: "Missed deposit" });
    if (one.kind !== "ok" || two.kind !== "ok") throw new Error("propose");
    expect(await body(await k.call("POST", `/v1/adjustments/${one.value.serial}/reject`, checker.token, { reason: "No such deposit" }))).toEqual({ status: "rejected" });
    expect((await body(await k.call("POST", `/v1/adjustments/${two.value.serial}/cancel`, checker.token, { reason: "Not mine" }))).error.code).toBe("ADMIN_FORBIDDEN");
    expect(await body(await k.call("POST", `/v1/adjustments/${two.value.serial}/cancel`, maker.token, { reason: "Wrong amount" }))).toEqual({ status: "cancelled" });
    const support = await k.signedIn("support");
    expect((await k.call("POST", "/v1/adjustments", support.token, { spec: { template: "fee_wallet_sweep", amount: "1" }, reason: "x" })).status).toBe(403);
  });
});
