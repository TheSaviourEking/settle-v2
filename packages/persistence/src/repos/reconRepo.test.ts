import { newId, usd } from "@settle/contracts";
import { depositEntry, holder, payoutCompleteEntry, payoutReserveEntry, settleFees, settleFeeWallet, userReserved } from "@settle/domain";
import { ReconRunNotRunningError, type Repos } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../db.js";
import { createUnitOfWork } from "../uow.js";
import { testCipher, useTestDb } from "../test/index.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const ADMIN = "0192f0a0-0000-7000-8000-0000000000a1";
const T0 = new Date("2026-12-10T10:00:00Z");
const min = (n: number) => new Date(T0.getTime() + n * 60_000);
/** What the recon loop passes: its deadline (10 min) plus 5 minutes before `startedAt`. */
const staleBefore = (startedAt: Date) => new Date(startedAt.getTime() - 15 * 60_000);
const S = "holder:fake:acc1:USDC";

/** The message of a database error, on the error or on the driver error drizzle wraps. */
async function dbError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const cause = (e as { cause?: { message?: string } }).cause;
    return cause?.message ?? (e as Error).message;
  }
  return "no error";
}

/** Runs `fn` as the database owner (resolve and escalate get their grants in Task 11). */
async function asOwner<T>(fn: (r: Repos) => Promise<T>): Promise<T> {
  const ownerDb = createDb(t.ownerUrl, { max: 1 });
  try {
    const silent = { info: () => {}, warn: () => {}, error: () => {}, child: () => silent };
    return await createUnitOfWork(ownerDb, { cipher: testCipher(), log: silent }).run(fn);
  } finally {
    await ownerDb.$client.end();
  }
}

async function start(id: string, at: Date, trigger: "scheduled" | "manual" = "scheduled"): Promise<boolean> {
  return t.uow.run((r) =>
    r.recon.startRun({ id, label: `REC-${at.getTime()}`, trigger, requestedBy: trigger === "manual" ? ADMIN : null, startedAt: at, staleBefore: staleBefore(at) }),
  );
}

async function finish(id: string, status: "completed" | "partial" | "failed", at: Date): Promise<void> {
  await t.uow.run((r) =>
    r.recon.finishRun(id, {
      status, finishedAt: at, blockNumber: 100n, walletsChecked: 1, walletsUnchecked: status === "partial" ? 1 : 0, found: 0, opened: 0,
      errorCode: status === "failed" ? "boom" : null, ledgerTotal: usd(10n), chainTotal: usd(9n),
    }),
  );
}

const caseInput = (runId: string, over: Partial<Parameters<Repos["recon"]["openOrUpdateCase"]>[0]> = {}) => ({
  kind: "wallet_shortfall" as const, subjectKey: S, userId: ADA, severity: "critical" as const,
  amount: 10n, ledger: 100n, chain: 90n, runId, at: T0, ...over,
});

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada')`;
});

describe("recon runs", () => {
  it("a second running run is refused", async () => {
    const [a, b] = [newId(), newId()];
    expect(await start(a, T0)).toBe(true);
    expect(await start(b, min(1))).toBe(false);
    const rows = await t.owner<{ id: string; status: string }[]>`select id, status from recon_runs`;
    expect(rows).toEqual([{ id: a, status: "running" }]);
    expect(await t.uow.run((r) => r.recon.activeRun())).toEqual({ id: a, status: "running" });
    await finish(a, "completed", min(2));
    expect(await t.uow.run((r) => r.recon.activeRun())).toBeNull();
    expect(await start(b, min(3))).toBe(true);
  });

  it("a requested run is recorded once and started by startRun with its id", async () => {
    const [a, b] = [newId(), newId()];
    expect(await t.uow.run((r) => r.recon.requestRun({ id: a, requestedBy: ADMIN, at: T0 }))).toBe(true);
    expect(await t.uow.run((r) => r.recon.requestRun({ id: b, requestedBy: ADMIN, at: min(1) }))).toBe(false);
    expect(await t.uow.run((r) => r.recon.activeRun())).toEqual({ id: a, status: "requested" });
    expect(await t.uow.run((r) => r.recon.nextRequested())).toEqual({ id: a, requestedBy: ADMIN });
    expect(await start(a, min(2), "manual")).toBe(true);
    const [run] = await t.uow.run((r) => r.recon.recentRuns(5));
    expect(run).toMatchObject({ id: a, status: "running", trigger: "manual", requestedBy: ADMIN, requestedAt: T0, startedAt: min(2), label: `REC-${min(2).getTime()}` });
    expect(await t.uow.run((r) => r.recon.nextRequested())).toBeNull();
    // Its id exists: asking again with it writes nothing.
    expect(await t.uow.run((r) => r.recon.requestRun({ id: a, requestedBy: ADMIN, at: min(3) }))).toBe(false);
    // Another request may wait while this one runs.
    expect(await t.uow.run((r) => r.recon.requestRun({ id: b, requestedBy: ADMIN, at: min(3) }))).toBe(true);
    expect((await t.owner`select count(*)::int as n from recon_runs`)[0]?.["n"]).toBe(2);
  });

  it("a running run past its deadline plus 5 minutes is marked failed (abandoned) and the next start proceeds", async () => {
    const old = newId();
    const now = min(30);
    await t.owner`insert into recon_runs (id, label, trigger, started_at, status) values (${old}, 'REC-old', 'scheduled', ${new Date(now.getTime() - 16 * 60_000)}, 'running')`;
    const next = newId();
    expect(await start(next, now)).toBe(true);
    const rows = await t.owner<{ id: string; status: string; error_code: string | null; finished_at: Date | null }[]>`
      select id, status, error_code, finished_at from recon_runs order by started_at`;
    expect(rows).toEqual([
      { id: old, status: "failed", error_code: "abandoned", finished_at: now },
      { id: next, status: "running", error_code: null, finished_at: null },
    ]);
  });

  it("a running run within its deadline is left alone", async () => {
    const live = newId();
    const now = min(30);
    await t.owner`insert into recon_runs (id, label, trigger, started_at, status) values (${live}, 'REC-live', 'scheduled', ${new Date(now.getTime() - 14 * 60_000)}, 'running')`;
    expect(await start(newId(), now)).toBe(false);
    expect(await t.owner`select status from recon_runs where id = ${live}`).toEqual([{ status: "running" }]);
  });

  it("a finished run is final and finishRun touches only a running run", async () => {
    const a = newId();
    await start(a, T0);
    await finish(a, "completed", min(1));
    expect(await t.uow.run((r) => r.recon.finishRun(a, { status: "failed", finishedAt: min(2), blockNumber: null, walletsChecked: 0, walletsUnchecked: 0, found: 0, opened: 0, errorCode: "x", ledgerTotal: null, chainTotal: null }))).toBe(false);
    expect(await dbError(t.owner`update recon_runs set status = 'failed' where id = ${a}`)).toMatch(/final/);
    expect(await t.uow.run((r) => r.recon.lastHeld())).toEqual({ ledgerTotal: 10n, chainTotal: 9n, walletsUnchecked: 0, finishedAt: min(1), label: `REC-${T0.getTime()}` });
    expect(await t.uow.run((r) => r.recon.lastFinished(2))).toEqual([{ id: a, status: "completed", finishedAt: min(1), errorCode: null }]);
  });

  it("previousReading skips runs that left the subject unchecked and reads none for a run that explained it", async () => {
    const [r1, r2, r3, r4] = [newId(), newId(), newId(), newId()];
    const obs = (runId: string, direction: "shortfall" | "surplus" | "unchecked", at: Date, kind: "wallet_shortfall" | "wallet_surplus" = "wallet_shortfall") =>
      t.uow.run((r) => r.recon.observe({ runId, kind, subjectKey: S, direction, amount: direction === "unchecked" ? 0n : 5n, ledger: null, chain: null, inFlight: null, at }));
    const prev = (subject: string, before: Date) => t.uow.run((r) => r.recon.previousReading("wallet_shortfall", subject, before));

    await start(r1, T0);
    await obs(r1, "shortfall", T0);
    await finish(r1, "completed", min(1));
    // Not read in r2: neither advances nor resets the streak.
    await start(r2, min(15));
    await obs(r2, "unchecked", min(15));
    await finish(r2, "partial", min(16));
    // A failed run is no reading at all.
    await start(r3, min(30));
    await obs(r3, "shortfall", min(30), "wallet_surplus");
    await finish(r3, "failed", min(31));

    expect(await prev(S, min(45))).toEqual({ direction: "shortfall" });
    expect(await prev("holder:fake:other:USDC", min(45))).toEqual({ direction: "none" });
    expect(await prev(S, T0)).toBeNull();
    expect(await t.uow.run((r) => r.recon.observation(r1, "wallet_shortfall", S))).toMatchObject({ direction: "shortfall", amount: 5n });

    // r4 read it and stored nothing: explained.
    await start(r4, min(45));
    await finish(r4, "completed", min(46));
    expect(await prev(S, min(60))).toEqual({ direction: "none" });
  });
  it("previousReading skips an unchecked row written under the other wallet kind", async () => {
    const [r1, r2] = [newId(), newId()];
    await start(r1, T0);
    await t.uow.run((r) => r.recon.observe({ runId: r1, kind: "wallet_shortfall", subjectKey: S, direction: "shortfall", amount: 5n, ledger: 10n, chain: 5n, inFlight: 0n, at: T0 }));
    await finish(r1, "completed", min(1));
    await start(r2, min(15));
    await t.uow.run((r) => r.recon.observe({ runId: r2, kind: "wallet_surplus", subjectKey: S, direction: "unchecked", amount: 0n, ledger: null, chain: null, inFlight: null, at: min(15) }));
    await finish(r2, "partial", min(16));
    expect(await t.uow.run((r) => r.recon.previousReading("wallet_shortfall", S, min(30)))).toEqual({ direction: "shortfall" });
  });

  it("previousReading reads no run older than the observation retention", async () => {
    const r1 = newId();
    await start(r1, T0);
    await finish(r1, "completed", min(1));
    // Within 30 days the run read and explained it; past 30 days its observations may be purged: no reading.
    expect(await t.uow.run((r) => r.recon.previousReading("wallet_shortfall", S, new Date(T0.getTime() + 29 * 86_400_000)))).toEqual({ direction: "none" });
    expect(await t.uow.run((r) => r.recon.previousReading("wallet_shortfall", S, new Date(T0.getTime() + 31 * 86_400_000)))).toBeNull();
  });

  it("a run inserts only as requested or running, with nothing finished", async () => {
    expect(await dbError(t.owner`insert into recon_runs (id, label, trigger, started_at, finished_at, status) values (${newId()}, 'REC-x', 'scheduled', ${T0}, ${min(1)}, 'completed')`)).toMatch(/recon run/);
    expect(await dbError(t.owner`insert into recon_runs (id, label, trigger, started_at, status, error_code) values (${newId()}, 'REC-x', 'scheduled', ${T0}, 'running', 'x')`)).toMatch(/recon run/);
    expect(await dbError(t.owner`insert into recon_runs (id, label, trigger, started_at, status, ledger_total) values (${newId()}, 'REC-x', 'scheduled', ${T0}, 'running', 5)`)).toMatch(/recon run/);
    expect((await t.owner`select count(*)::int as n from recon_runs`)[0]?.["n"]).toBe(0);
  });
});

describe("recon cases", () => {
  let r1 = "";
  let r2 = "";
  beforeEach(async () => {
    [r1, r2] = [newId(), newId()];
    await start(r1, T0);
  });
  /** r1 finishes and r2 starts: only a running run writes cases. */
  const next = async () => {
    await finish(r1, "completed", min(1));
    await start(r2, min(15));
  };

  it("one unresolved case per kind and subject, and a resolved case stays resolved", async () => {
    const first = await t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r1)));
    expect(first).toMatchObject({ opened: true, serial: "D-1001" });
    expect(await asOwner((r) => r.recon.caseForUpdate(first.caseId))).toMatchObject({ id: first.caseId, serial: "D-1001" });
    expect(await asOwner((r) => r.recon.caseForUpdate(newId()))).toBeNull();
    expect(await asOwner((r) => r.recon.caseForUpdate("D-1001"))).toBeNull();
    // Another kind on the same subject is another case.
    expect(await t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r1, { kind: "wallet_surplus", severity: "warn" })))).toMatchObject({ opened: true, serial: "D-1002" });
    expect(await dbError(t.owner`insert into recon_cases (id, kind, subject_key, severity, amount, opened_run_id, last_run_id, opened_at)
      values (${newId()}, 'wallet_shortfall', ${S}, 'info', 1, ${r1}, ${r1}, ${T0})`)).toMatch(/duplicate key/);
    expect(await t.uow.run((r) => r.recon.unresolvedSubjects("wallet_shortfall"))).toEqual([S]);

    expect(await asOwner((r) => r.recon.resolve("D-1001", { by: ADMIN, note: "explained by a late deposit", at: min(20) }))).toBe(true);
    expect(await asOwner((r) => r.recon.resolve("D-1001", { by: ADMIN, note: "again", at: min(21) }))).toBe(false);
    expect(await t.uow.run((r) => r.recon.caseBySerial("D-1001"))).toMatchObject({ status: "resolved", resolvedBy: ADMIN, resolvedAt: min(20), resolutionNote: "explained by a late deposit" });
    expect(await t.uow.run((r) => r.recon.unresolvedSubjects("wallet_shortfall"))).toEqual([]);
    // Even the owner cannot reopen or rewrite it.
    expect(await dbError(t.owner`update recon_cases set status = 'open' where serial = 'D-1001'`)).toMatch(/resolved/);
    expect(await dbError(t.owner`update recon_cases set resolution_note = 'changed' where serial = 'D-1001'`)).toMatch(/resolved/);
    // The variance again: a new case (the refused insert above spent a serial).
    await next();
    const again = await t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r2)));
    expect(again.opened).toBe(true);
    expect(again.serial).not.toBe("D-1001");
    expect((await t.uow.run((r) => r.recon.listCases({ status: "open", severity: "critical" }))).map((c) => c.serial)).toEqual([again.serial]);
  });

  it("openOrUpdateCase on an existing unresolved case updates it through ON CONFLICT and appends seen", async () => {
    const a = await t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r1)));
    await next();
    const b = await t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r2, { amount: 20n, chain: 80n, at: min(15) })));
    expect(b).toEqual({ caseId: a.caseId, serial: a.serial, opened: false });
    const rows = await t.owner`select amount, chain, opened_run_id, last_run_id from recon_cases`;
    expect(rows).toEqual([{ amount: "20", chain: "80", opened_run_id: r1, last_run_id: r2 }]);
    expect((await t.uow.run((r) => r.recon.caseEvents(a.caseId))).map((e) => e.event)).toEqual(["opened", "seen"]);
  });

  it("markCleared sets cleared_at once", async () => {
    const a = await t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r1)));
    await next();
    expect(await t.uow.run((r) => r.recon.markCleared("wallet_shortfall", S, r2, min(15)))).toBe(true);
    expect(await t.uow.run((r) => r.recon.markCleared("wallet_shortfall", S, r2, min(16)))).toBe(false);
    expect(await t.uow.run((r) => r.recon.caseBySerial(a.serial))).toMatchObject({ status: "open", clearedAt: min(15) });
    expect((await t.uow.run((r) => r.recon.caseEvents(a.caseId))).map((e) => e.event)).toEqual(["opened", "cleared"]);
  });

  it("a cleared case seen again has cleared_at reset", async () => {
    const a = await t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r1)));
    await next();
    await t.uow.run((r) => r.recon.markCleared("wallet_shortfall", S, r2, min(15)));
    expect(await t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r2, { at: min(16) })))).toMatchObject({ opened: false });
    expect((await t.uow.run((r) => r.recon.caseBySerial(a.serial)))?.clearedAt).toBeNull();
    const events = await t.uow.run((r) => r.recon.caseEvents(a.caseId));
    expect(events.map((e) => [e.event, e.detail["recurred"] ?? null])).toEqual([["opened", null], ["cleared", null], ["seen", true]]);
  });

  it("case events are append-only, even for the owner", async () => {
    const a = await t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r1)));
    await t.uow.run((r) => r.recon.appendCaseEvent(a.caseId, { at: min(2), actor: ADMIN, event: "escalated", detail: { note: "look" } }));
    expect(await dbError(t.owner`update recon_case_events set actor = 'x'`)).toMatch(/append-only/);
    expect(await dbError(t.owner`delete from recon_case_events`)).toMatch(/append-only/);
    expect(await dbError(t.owner`truncate recon_case_events cascade`)).toMatch(/append-only/);
    expect(await dbError(t.db.$client`update recon_case_events set actor = 'x'`)).toMatch(/permission denied/);
    expect(await dbError(t.owner`delete from recon_cases`)).toMatch(/kept/);
    expect(await t.uow.run((r) => r.recon.caseEvents(a.caseId))).toHaveLength(2);
  });

  it("escalate moves an open case once and records who", async () => {
    const a = await t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r1)));
    expect(await asOwner((r) => r.recon.escalate(a.serial, ADMIN, "needs the owner", min(3)))).toBe(true);
    expect(await asOwner((r) => r.recon.escalate(a.serial, ADMIN, "again", min(4)))).toBe(false);
    expect(await t.uow.run((r) => r.recon.caseBySerial(a.serial))).toMatchObject({ status: "escalated", escalatedBy: ADMIN, escalatedAt: min(3) });
    expect(await dbError(t.owner`update recon_cases set status = 'open' where id = ${a.caseId}`)).toMatch(/open/);
    expect((await t.uow.run((r) => r.recon.caseEvents(a.caseId))).map((e) => e.event)).toEqual(["opened", "escalated"]);
  });

  it("seeing an open case again spends no serial", async () => {
    await t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r1)));
    await next();
    await t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r2)));
    await t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r2, { amount: 11n })));
    expect(await t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r2, { kind: "fee_wallet", subjectKey: "settle:fee_wallet" })))).toMatchObject({ opened: true, serial: "D-1002" });
  });

  it("a run marked abandoned can no longer write observations or cases", async () => {
    await next();
    await t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r2, { kind: "stuck_payout", subjectKey: "p1" })));
    // r2 is stale: a later start abandons it.
    await t.owner`update recon_runs set started_at = ${new Date(min(60).getTime() - 16 * 60_000)} where id = ${r2}`;
    expect(await start(newId(), min(60))).toBe(true);
    const before = await t.owner`select (select count(*)::int from recon_cases) as cases, (select count(*)::int from recon_case_events) as events, (select count(*)::int from recon_observations) as obs`;
    await expect(t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r2)))).rejects.toThrow(ReconRunNotRunningError);
    await expect(t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r2, { kind: "stuck_payout", subjectKey: "p1", amount: 99n })))).rejects.toThrow(ReconRunNotRunningError);
    await expect(t.uow.run((r) => r.recon.markCleared("stuck_payout", "p1", r2, min(61)))).rejects.toThrow(ReconRunNotRunningError);
    await expect(t.uow.run((r) => r.recon.observe({ runId: r2, kind: "wallet_shortfall", subjectKey: S, direction: "shortfall", amount: 1n, ledger: null, chain: null, inFlight: null, at: min(61) }))).rejects.toThrow(ReconRunNotRunningError);
    const c = await t.uow.run((r) => r.recon.caseBySerial("D-1001"));
    await expect(t.uow.run((r) => r.recon.appendCaseEvent(c?.id ?? "", { at: min(61), actor: "recon", event: "seen", runId: r2 }))).rejects.toThrow(ReconRunNotRunningError);
    const after = await t.owner`select (select count(*)::int from recon_cases) as cases, (select count(*)::int from recon_case_events) as events, (select count(*)::int from recon_observations) as obs`;
    expect(after).toEqual(before);
    expect(c).toMatchObject({ amount: 10n, clearedAt: null });
  });

  it("a case inserts only as open, with no escalation, resolution or adjustment", async () => {
    const ins = (extra: string) =>
      t.owner.unsafe(`insert into recon_cases (id, kind, subject_key, severity, amount, opened_run_id, last_run_id, opened_at${extra ? ", " + extra.split("=")[0] : ""})
        values ('${newId()}', 'stuck_payout', 'p9', 'info', 1, '${r1}', '${r1}', now()${extra ? ", " + extra.split("=")[1] : ""})`);
    expect(await dbError(ins("status='escalated'"))).toMatch(/recon case/);
    expect(await dbError(ins(`escalated_by='${ADMIN}'`))).toMatch(/recon case/);
    expect(await dbError(ins(`resolved_by='${ADMIN}'`))).toMatch(/recon case/);
    expect(await dbError(ins("resolution_note='x'"))).toMatch(/recon case/);
    expect(await dbError(ins("cleared_at=now()"))).toMatch(/recon case/);
    expect((await t.owner`select count(*)::int as n from recon_cases`)[0]?.["n"]).toBe(0);
  });

  it("the app role can take a case serial", async () => {
    const [row] = await t.db.$client<{ serial: string }[]>`insert into recon_cases (id, kind, subject_key, severity, amount, opened_run_id, last_run_id, opened_at)
      values (${newId()}, 'negative_balance', 'user:x:available', 'critical', 1, ${r1}, ${r1}, ${T0.toISOString()}) returning serial`;
    expect(row?.serial).toBe("D-1001");
  });

  it("the app role can update a case's run fields but not resolve it", async () => {
    const a = await t.uow.run((r) => r.recon.openOrUpdateCase(caseInput(r1)));
    await next();
    await t.db.$client`update recon_cases set last_run_id = ${r2}, amount = 3, ledger = 1, chain = 2, severity = 'info', cleared_at = ${min(15).toISOString()} where id = ${a.caseId}`;
    expect(await dbError(t.db.$client`update recon_cases set status = 'resolved', resolved_by = ${ADMIN}, resolved_at = now(), resolution_note = 'x' where id = ${a.caseId}`)).toMatch(/permission denied/);
    expect(await dbError(t.db.$client`update recon_cases set resolved_by = ${ADMIN} where id = ${a.caseId}`)).toMatch(/permission denied/);
    expect(await dbError(t.uow.run((r) => r.recon.resolve(a.serial, { by: ADMIN, note: "n", at: min(20) })))).toMatch(/permission denied/);
    expect(await dbError(t.db.$client`insert into adjustments (id, template, spec, amount, reason, proposed_by, proposed_at)
      values (${newId()}, 'fee_wallet_sweep', '{"template":"fee_wallet_sweep","amount":"5"}', 5, 'r', ${ADMIN}, now())`)).toMatch(/permission denied/);
  });
});

describe("recon reads", () => {
  let BANK = "";

  async function wallet(): Promise<void> {
    await t.owner`insert into wallet_accounts (id, user_id, provider, provider_account_id) values (${newId()}, ${ADA}, 'fake', 'acc1')`;
    await t.owner`insert into wallet_addresses (chain, address, user_id, provider_account_id) values ('base', '0xada', ${ADA}, 'acc1')`;
  }

  async function payout(state: string, amountUsd: bigint, updatedAt = T0): Promise<string> {
    const id = newId();
    const q = newId();
    await t.owner`insert into payout_quotes (id, user_id, bank_account_id, amount_usd, fee_bps, fee_usd, provider_rate, effective_rate, ngn_gross_kobo,
        fee_ngn_kobo, ngn_net_kobo, expires_at, provider_expires_at, fee_version, risk_version, limits_version)
      values (${q}, ${ADA}, ${BANK}, ${String(amountUsd)}, 0, 0, '1416.74', '1416.74', 100, 0, 100, ${T0}, ${T0}, 1, 1, 1)`;
    await t.owner`insert into payouts (id, user_id, serial, quote_id, bank_account_id, bank_label, amount_usd, fee_usd, fee_bps,
        ngn_net_kobo, effective_rate, funding_mode, state, fee_version, risk_version, limits_version, created_at, updated_at)
      values (${id}, ${ADA}, ${`S-${id}`}, ${q}, ${BANK}, 'GTBank 6789', ${String(amountUsd)}, 0, 0, 100, '1416.74', 'deposit_address', ${state}, 1, 1, 1, ${updatedAt}, ${updatedAt})`;
    return id;
  }

  async function transfer(state: string, amountUsd: bigint, bufferUsd: bigint, from = ADA): Promise<string> {
    const id = newId();
    const q = newId();
    const to = from === ADA ? BOB : ADA;
    await t.owner`insert into transfer_quotes (id, user_id, kind, recipient_user_id, to_address, amount_usd, buffer_usd, estimate_usd, risk_version, limits_version, flags_version, expires_at)
      values (${q}, ${from}, 'send', ${to}, '0xb0b', ${String(amountUsd)}, ${String(bufferUsd)}, 0, 1, 1, 1, ${T0})`;
    await t.owner`insert into transfers (id, user_id, serial, quote_id, kind, recipient_user_id, to_address, amount_usd, buffer_usd, state, updated_at)
      values (${id}, ${from}, ${`T-${id}`}, ${q}, 'send', ${to}, '0xb0b', ${String(amountUsd)}, ${String(bufferUsd)}, ${state}, ${T0})`;
    return id;
  }

  beforeEach(async () => {
    await t.owner`insert into users (id, username, display_name) values (${BOB}, 'bob', 'Bob')`;
    await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA", verified: true, now: T0 }));
    BANK = (await t.owner<{ id: string }[]>`select id from bank_accounts`)[0]?.id ?? "";
  });

  it("inFlightByHolder counts a funded payout's amount plus the allowance and ignores a completed one", async () => {
    await wallet();
    await payout("funded", 50_000_000n);
    await payout("completed", 20_000_000n);
    await payout("reserved", 7_000_000n); // not yet funding: no money has left
    // A sending withdrawal holds amount + buffer; a sent one only its buffer until its complete entry.
    await transfer("sending", 3_000_000n, 100_000n);
    await transfer("sent", 4_000_000n, 200_000n);
    const m = await t.uow.run((r) => r.recon.inFlightByHolder(usd(500_000n)));
    expect(m).toEqual(new Map([[holder("fake", "acc1", "USDC"), 50_500_000n + 3_100_000n + 200_000n]]));
    expect(await t.uow.run((r) => r.recon.reconWallets("base"))).toEqual([{ userId: ADA, provider: "fake", providerAccountId: "acc1", address: "0xada" }]);
  });

  it("reserveMismatches finds a reserved balance with no open payout or transfer", async () => {
    const done = await payout("completed", 5_000_000n);
    const open = await payout("funded", 6_000_000n);
    await t.uow.run(async (r) => {
      await r.ledger.ensureAccount(`user:${ADA}:available`, "user_available");
      await r.ledger.ensureAccount(userReserved(ADA), "user_reserved");
      // Reserved for the open payout: accounted for. Reserved for a completed one that never consumed it: not.
      await r.ledger.post(payoutReserveEntry({ payoutId: open, userId: ADA, amount: usd(6_000_000n) }));
      await r.ledger.post(payoutReserveEntry({ payoutId: done, userId: ADA, amount: usd(5_000_000n) }));
    });
    expect(await t.uow.run((r) => r.recon.reserveMismatches())).toEqual([{ userId: ADA, reserved: 11_000_000n, open: 6_000_000n }]);
    expect(await t.uow.run((r) => r.recon.negativeUserBalances())).toEqual([{ accountKey: `user:${ADA}:available`, userId: ADA, amount: 11_000_000n }]);
  });

  it("inFlightByHolder counts a needs_review payout only when money may have left", async () => {
    await wallet();
    // Flagged before funding (a deposit-address payout whose rates drifted): no money left.
    await payout("needs_review", 9_000_000n);
    const funded = await payout("needs_review", 4_000_000n);
    await t.owner`update payouts set funded_at = ${T0} where id = ${funded}`;
    const started = await payout("needs_review", 2_000_000n);
    await t.owner`update payouts set funding_from_block = 10 where id = ${started}`;
    const pulled = await payout("needs_review", 1_000_000n);
    await t.owner`update payouts set funding_mode = 'from_account' where id = ${pulled}`;
    expect(await t.uow.run((r) => r.recon.inFlightByHolder(usd(0n)))).toEqual(new Map([[holder("fake", "acc1", "USDC"), 7_000_000n]]));
  });

  it("inFlightByHolder counts each item once, against the account its Base address belongs to", async () => {
    await wallet();
    // A second address on another chain and a second Base address: still one holder, each item once.
    await t.owner`insert into wallet_addresses (chain, address, user_id, provider_account_id) values ('ethereum', '0xada', ${ADA}, 'acc1'), ('base', '0xada2', ${ADA}, 'acc1')`;
    await payout("funded", 5_000_000n);
    expect(await t.uow.run((r) => r.recon.inFlightByHolder(usd(0n)))).toEqual(new Map([[holder("fake", "acc1", "USDC"), 5_000_000n]]));
    // A user with no Base address has nothing a payout could leave from.
    await t.owner`insert into wallet_accounts (id, user_id, provider, provider_account_id) values (${newId()}, ${BOB}, 'fake', 'acc2')`;
    await t.owner`insert into wallet_addresses (chain, address, user_id, provider_account_id) values ('ethereum', '0xb0b', ${BOB}, 'acc2')`;
    await transfer("sending", 3_000_000n, 0n, BOB);
    expect(await t.uow.run((r) => r.recon.inFlightByHolder(usd(0n)))).toEqual(new Map([[holder("fake", "acc1", "USDC"), 5_000_000n]]));
  });

  it("a payout whose status could not be read goes behind fresh ones", async () => {
    const old = await payout("completed", 5_000_000n, T0);
    const fresh = await payout("completed", 5_000_000n, min(1));
    expect(await t.uow.run((r) => r.recon.payoutsToReconcile(min(10), 1))).toEqual([{ id: old, state: "completed", initiated: false }]);
    await t.uow.run((r) => r.recon.markPayoutTried(old, min(20)));
    expect(await t.uow.run((r) => r.recon.payoutsToReconcile(min(10), 1))).toEqual([{ id: fresh, state: "completed", initiated: false }]);
    expect(await t.uow.run((r) => r.recon.payoutsToReconcile(min(10), 5))).toEqual([{ id: fresh, state: "completed", initiated: false }, { id: old, state: "completed", initiated: false }]);
    // Trying never marks it checked: it stays a candidate.
    const [row] = await t.owner<{ checked: Date | null; tried: Date | null }[]>`select recon_checked_at as checked, recon_tried_at as tried from payouts where id = ${old}`;
    expect(row).toEqual({ checked: null, tried: min(20) });
  });

  it("feeWalletBalance is zero before the account exists, then its balance", async () => {
    expect(await t.uow.run((r) => r.recon.feeWalletBalance())).toBe(0n);
    const p = await payout("completed", 5_000_000n);
    await t.uow.run(async (r) => {
      await r.ledger.ensureAccount(userReserved(ADA), "user_reserved");
      await r.ledger.ensureAccount(holder("fake", "acc1", "USDC"), "holder");
      await r.ledger.ensureAccount(settleFeeWallet(), "settle_fee_wallet");
      await r.ledger.ensureAccount(settleFees(), "settle_fees");
      await r.ledger.post(payoutCompleteEntry({ payoutId: p, userId: ADA, holderKey: holder("fake", "acc1", "USDC"), amount: usd(5_000_000n), feeUsd: usd(40_000n) }));
    });
    expect(await t.uow.run((r) => r.recon.feeWalletBalance())).toBe(40_000n);
  });

  it("payoutsToReconcile lists settled terminal payouts once, and stuck lists open ones past the cut-off", async () => {
    const done = await payout("completed", 5_000_000n, T0);
    await payout("failed", 5_000_000n, min(30)); // too recent
    await payout("needs_review", 5_000_000n, T0);
    const slow = await payout("processing", 5_000_000n, T0);
    expect(await t.uow.run((r) => r.recon.payoutsToReconcile(min(10), 50))).toEqual([{ id: done, state: "completed", initiated: false }]);
    await t.uow.run((r) => r.recon.markPayoutReconciled(done, min(11)));
    expect(await t.uow.run((r) => r.recon.payoutsToReconcile(min(10), 50))).toEqual([]);
    const tr = await transfer("send_unknown", 2_000_000n, 0n);
    expect(await t.uow.run((r) => r.recon.stuck(min(10)))).toEqual([
      { kind: "stuck_payout", id: slow, userId: ADA, amount: 5_000_000n, since: T0 },
      { kind: "stuck_transfer", id: tr, userId: ADA, amount: 2_000_000n, since: T0 },
    ]);
  });

  it("payoutsToReconcile skips a payout the provider refused at initiate, and keeps one that never got that far", async () => {
    // Refused at initiate: the adapter only answers rejected once the provider says it holds no such payment.
    const refused = await payout("failed", 5_000_000n, T0);
    await t.owner`update payouts set failure_reason = 'initiate_rejected:PAYOUT_DECLINED' where id = ${refused}`;
    // Given up before the call (no bank account): an earlier attempt may have reached the provider.
    const unread = await payout("failed", 5_000_000n, T0);
    await t.owner`update payouts set failure_reason = 'bank_account_unavailable' where id = ${unread}`;
    // Initiated, then failed: the provider holds it.
    const sent = await payout("failed", 5_000_000n, T0);
    await t.owner`update payouts set failure_reason = 'initiate_rejected:PAYOUT_DECLINED', initiated_at = ${T0} where id = ${sent}`;
    const due = await t.uow.run((r) => r.recon.payoutsToReconcile(min(10), 50));
    expect(due.map((p) => p.id).sort()).toEqual([unread, sent].sort());
    expect(due.find((p) => p.id === sent)).toEqual({ id: sent, state: "failed", initiated: true });
    expect(due.find((p) => p.id === unread)).toEqual({ id: unread, state: "failed", initiated: false });
  });

  it("holderBalances and unsupportedDeposits read the ledger and the deposits", async () => {
    const h = holder("fake", "acc1", "USDC");
    await t.uow.run(async (r) => {
      await r.ledger.ensureAccount(h, "holder");
      await r.ledger.ensureAccount(`user:${ADA}:available`, "user_available");
    });
    await t.uow.run((r) =>
      r.ledger.post(depositEntry({ userId: ADA, provider: "fake", providerAccountId: "acc1", asset: "USDC", chain: "base", txHash: "0x" + "cd".repeat(32), logIndex: 0, amount: usd(7n) })),
    );
    expect(await t.uow.run((r) => r.recon.holderBalances())).toEqual(new Map([[h, 7n]]));
    const dep = newId();
    await t.owner`insert into deposits (id, chain, tx_hash, log_index, user_id, to_address, token_contract, raw_amount, status)
      values (${dep}, 'base', ${"0x" + "ab".repeat(32)}, 0, ${ADA}, '0xada', '0xtoken', 123456789, 'unsupported')`;
    expect(await t.uow.run((r) => r.recon.unsupportedDeposits())).toEqual([{ id: dep, userId: ADA, rawAmount: 123456789n, tokenContract: "0xtoken" }]);
  });
});
