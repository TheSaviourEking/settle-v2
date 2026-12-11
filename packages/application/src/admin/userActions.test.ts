import { newId, type AdminRole, type Outcome } from "@settle/contracts";
import { FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { Logger, UnitOfWork } from "@settle/ports";
import { createHash } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { notMeToken } from "../compliance/notices.js";
import { detailOf } from "../payouts/refusal.js";
import { RECON_RUN_TOPIC } from "../recon/run.js";
import type { AdminCaller } from "./auth.js";
import {
  addUserNote,
  closeComplianceCase,
  confirmContactsFromConsole,
  escalateReconCase,
  freezeUser,
  REVEAL_LIMIT,
  reprovisionUserWallet,
  requestReconRun,
  resolveReconCase,
  revealUserField,
  unlockUserCodes,
  type UserActionDeps,
} from "./userActions.js";

const t = useTestDb();
const NOW = new Date("2026-12-10T10:00:00Z");
const MIN = 60_000;
const DAY = 86_400_000;
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const BOB = "0192f0a0-0000-7000-8000-0000000000b2";
const EMAIL = "ada@example.com";
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };

type Line = { level: "info" | "warn" | "error"; event: string; fields: Record<string, unknown> | undefined };
let logged: Line[];
const logger = (): Logger => {
  const l: Logger = {
    info: (event, fields) => void logged.push({ level: "info", event, fields }),
    warn: (event, fields) => void logged.push({ level: "warn", event, fields }),
    error: (event, fields) => void logged.push({ level: "error", event, fields }),
    child: () => l,
  };
  return l;
};
let clock: FixedClock;
const deps = (uow: UnitOfWork = t.adminUow): UserActionDeps => ({ uow, clock, log: logger() });

const admins: Record<AdminRole, string> = {
  owner: "0192f0a0-0000-7000-8000-00000000ad01",
  operations: "0192f0a0-0000-7000-8000-00000000ad02",
  support: "0192f0a0-0000-7000-8000-00000000ad03",
  read_only: "0192f0a0-0000-7000-8000-00000000ad04",
};
/** A signed-in admin of `role` whose sudo window is open (or lapsed). */
const caller = (role: AdminRole, sudo = true): AdminCaller => ({
  adminId: admins[role],
  role,
  name: role,
  sessionId: `session-${role}`,
  requestId: `req-${role}`,
  auth: "passkey:platform",
  sudoUntil: new Date(NOW.getTime() + (sudo ? 5 : -1) * MIN),
});

const code = (o: Outcome<unknown>) => (o.kind === "rejected" ? o.code : o.kind);
function value<T>(o: Outcome<T>): T {
  if (o.kind !== "ok") throw new Error(`expected ok, got ${JSON.stringify(o)}`);
  return o.value;
}
const audits = () =>
  t.owner<{ actor: string; action: string; subject_id: string; admin_id: string | null; category: string | null; target: string | null; request_id: string | null; auth: string | null; note: string | null }[]>`
    select actor, action, subject_id, admin_id, category, target, request_id, auth, note from ops_audit where action not like 'admin:%' order by at, id`;
const frozenAt = async (id = ADA) => (await t.owner<{ frozen_at: Date | null }[]>`select frozen_at from users where id = ${id}`)[0]?.frozen_at;

/** A second owner connection, for holding a lock while the code under test waits on it. */
let probe: postgres.Sql | undefined;
afterAll(async () => {
  await probe?.end();
});

/** A uow whose audit writes fail: everything else as the admin login does it. */
const failingAudit = (): UnitOfWork => ({
  run: (fn) =>
    t.adminUow.run((r) =>
      fn({
        ...r,
        compliance: {
          ...r.compliance,
          audit: async () => {
            throw new Error("audit down");
          },
        },
      }),
    ),
});

beforeEach(async () => {
  clock = new FixedClock(NOW);
  logged = [];
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason) values ('risk_settings', 1, ${t.owner.json(RISK)}, '1970-01-01', 'seed', 'test')`;
  await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada', 'ready', 2), (${BOB}, 'bob', 'Bob', 'needs_review', 1)`;
  await t.owner`insert into contacts (kind, value, user_id) values ('email', ${EMAIL}, ${ADA}), ('phone', '+2348011112222', ${ADA})`;
  await t.adminUow.run(async (r) => {
    for (const [role, id] of Object.entries(admins)) {
      await r.admin.insertAdmin({ id, email: `${role}@settle.test`, name: role, role: role as AdminRole, status: "active", invitedBy: null, createdAt: NOW });
    }
  });
});

describe("the gate of every user action", () => {
  it("permission, then sudo (not for notes or escalation), then the reason", async () => {
    expect(code(await freezeUser(deps(), caller("support"), { username: "ada", reason: "Suspicious logins" }))).toBe("ADMIN_FORBIDDEN");
    expect(code(await freezeUser(deps(), caller("operations", false), { username: "ada", reason: "Suspicious logins" }))).toBe("ADMIN_SUDO_REQUIRED");
    expect(code(await freezeUser(deps(), caller("operations"), { username: "ada", reason: "called +2348031234567" }))).toBe("ADMIN_REASON_PII");
    expect(code(await freezeUser(deps(), caller("operations"), { username: "ada", reason: " " }))).toBe("ADMIN_REASON_REQUIRED");
    expect(code(await freezeUser(deps(), caller("operations"), { username: "nobody", reason: "Suspicious logins" }))).toBe("NOT_FOUND");
    expect(await frozenAt()).toBeNull();
    expect(code(await addUserNote(deps(), caller("support", false), { username: "ada", text: "Asked about a payout" }))).toBe("ok");
    expect(code(await addUserNote(deps(), caller("read_only"), { username: "ada", text: "Asked about a payout" }))).toBe("ADMIN_FORBIDDEN");
    expect(code(await addUserNote(deps(), caller("support"), { username: "ada", text: "wrote to ada@example.com" }))).toBe("ADMIN_REASON_PII");
    expect((await audits()).map((a) => a.action)).toEqual(["note:add"]);
  });
});

describe("freeze", () => {
  it("freezes now and audits freeze (USR) with the admin, request and auth; a second freeze is CONFLICT", async () => {
    expect(value(await freezeUser(deps(), caller("operations"), { username: "ada", reason: "Suspicious logins" }))).toEqual({ frozenAt: NOW.toISOString() });
    expect(await frozenAt()).toEqual(NOW);
    expect(await audits()).toEqual([
      { actor: `admin:${admins.operations}`, action: "freeze", subject_id: ADA, admin_id: admins.operations, category: "USR", target: "ada", request_id: "req-operations", auth: "passkey:platform", note: "Suspicious logins" },
    ]);
    expect(code(await freezeUser(deps(), caller("owner"), { username: "ada", reason: "Again" }))).toBe("CONFLICT");
    expect(await audits()).toHaveLength(1);
  });
});

describe("reveal", () => {
  it("reveal writes its audit row before answering, and a failed audit reveals nothing", async () => {
    const shown = await revealUserField(deps(), caller("support"), { username: "ada", field: "email", reason: "Customer asked on a call" });
    expect(value(shown)).toEqual({ value: EMAIL });
    expect(await audits()).toEqual([expect.objectContaining({ action: "pii:reveal:email", category: "PII", admin_id: admins.support, subject_id: ADA, request_id: "req-support" })]);
    await expect(revealUserField(deps(failingAudit()), caller("support"), { username: "ada", field: "phone", reason: "Customer asked on a call" })).rejects.toThrow("audit down");
    expect(await audits()).toHaveLength(1);
    // The failed reveal spent nothing of the hour's budget either.
    expect((await t.owner<{ n: number }[]>`select count(*)::int as n from rate_events where bucket = ${`route:admin_reveal:${admins.support}`}`)[0]?.n).toBe(1);
  });

  it("a bank account is revealed by its id; a field that is not there is NOT_FOUND with nothing audited", async () => {
    const bankId = await t.uow.run(async (r) => {
      await r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA", verified: true, now: NOW });
      return (await r.accounts.listBankAccountsPublic(ADA))[0]?.id ?? "";
    });
    expect(value(await revealUserField(deps(), caller("owner"), { username: "ada", field: `bank:${bankId}`, reason: "Payout dispute" }))).toEqual({ value: "0123456789" });
    expect((await audits()).map((a) => a.action)).toEqual([`pii:reveal:bank:${bankId}`]);
    expect(code(await revealUserField(deps(), caller("owner"), { username: "bob", field: "phone", reason: "Payout dispute" }))).toBe("NOT_FOUND");
    expect(code(await revealUserField(deps(), caller("owner"), { username: "ada", field: `bank:${newId()}`, reason: "Payout dispute" }))).toBe("NOT_FOUND");
    expect(code(await revealUserField(deps(), caller("owner"), { username: "ada", field: "bvn", reason: "Payout dispute" }))).toBe("VALIDATION");
    expect(code(await revealUserField(deps(), caller("read_only"), { username: "ada", field: "email", reason: "Payout dispute" }))).toBe("ADMIN_FORBIDDEN");
    expect(await audits()).toHaveLength(1);
  });

  it("the 21st reveal in an hour is RATE_LIMITED", async () => {
    for (let i = 0; i < REVEAL_LIMIT.count; i++) expect(code(await revealUserField(deps(), caller("support"), { username: "ada", field: "email", reason: "Call" }))).toBe("ok");
    expect(code(await revealUserField(deps(), caller("support"), { username: "ada", field: "email", reason: "Call" }))).toBe("RATE_LIMITED");
    expect(await audits()).toHaveLength(REVEAL_LIMIT.count);
    // Per admin: another admin still may.
    expect(code(await revealUserField(deps(), caller("owner"), { username: "ada", field: "email", reason: "Call" }))).toBe("ok");
    clock.advance(REVEAL_LIMIT.windowMs);
    const later = { ...caller("support"), sudoUntil: new Date(clock.now().getTime() + MIN) };
    expect(code(await revealUserField(deps(), later, { username: "ada", field: "email", reason: "Call" }))).toBe("ok");
  });
});

describe("codes and wallets", () => {
  it("unlock clears the user's code buckets and audits codes:unlock", async () => {
    await t.owner`insert into rate_events (bucket, at) values (${`code:contact:email:${EMAIL}`}, ${NOW}), (${`stepup:user:${ADA}`}, ${NOW})`;
    expect(value(await unlockUserCodes(deps(), caller("support"), { username: "ada", reason: "Locked out on a call" }))).toEqual({ cleared: 2 });
    expect(await t.owner`select 1 from rate_events`).toHaveLength(0);
    expect((await audits()).map((a) => [a.action, a.category])).toEqual([["codes:unlock", "USR"]]);
  });

  it("reprovision on a ready wallet is refused; otherwise it enqueues wallet.provision keyed by the request", async () => {
    expect(code(await reprovisionUserWallet(deps(), caller("support"), { username: "ada", reason: "Wallet stuck" }))).toBe("CONFLICT");
    expect(value(await reprovisionUserWallet(deps(), caller("support"), { username: "bob", reason: "Wallet stuck" }))).toEqual({ queued: true });
    expect(await t.owner`select topic, key, payload from outbox`).toEqual([{ topic: "wallet.provision", key: `wallet.provision:${BOB}:req-support`, payload: { userId: BOB } }]);
    expect((await audits()).map((a) => [a.action, a.subject_id])).toEqual([["wallet:reprovision", BOB]]);
  });
});

describe("reconciliation", () => {
  async function openCase(severity: "critical" | "warn"): Promise<string> {
    const runId = newId();
    return t.uow.run(async (r) => {
      await r.recon.startRun({ id: runId, label: "REC-1210-1000", trigger: "scheduled", requestedBy: null, startedAt: NOW, staleBefore: new Date(NOW.getTime() - DAY) });
      const c = await r.recon.openOrUpdateCase({ kind: "wallet_shortfall", subjectKey: `holder:fake:${runId}:USDC`, userId: ADA, severity, amount: 5_000_000n, ledger: 5_000_000n, chain: 0n, runId, at: NOW });
      await r.recon.finishRun(runId, { status: "completed", finishedAt: NOW, blockNumber: 1n, walletsChecked: 1, walletsUnchecked: 0, found: 1, opened: 1, errorCode: null, ledgerTotal: null, chainTotal: null });
      return c.serial;
    });
  }

  it("run now while a run is running or requested is RECON_RUNNING", async () => {
    const id = newId();
    await t.adminUow.run((r) => r.recon.requestRun({ id, requestedBy: admins.operations, at: NOW }));
    expect(code(await requestReconRun(deps(), caller("operations"), { reason: "After the provider outage" }))).toBe("RECON_RUNNING");
    await t.uow.run((r) => r.recon.startRun({ id, label: "REC-1210-1000", trigger: "manual", requestedBy: admins.operations, startedAt: NOW, staleBefore: new Date(NOW.getTime() - DAY) }));
    expect(await t.owner`select status from recon_runs`).toEqual([{ status: "running" }]);
    expect(code(await requestReconRun(deps(), caller("operations"), { reason: "After the provider outage" }))).toBe("RECON_RUNNING");
    expect(await t.owner`select 1 from outbox`).toHaveLength(0);
    expect(await audits()).toHaveLength(0);
  });

  it("run now enqueues recon.run and answers its runId", async () => {
    const { runId } = value(await requestReconRun(deps(), caller("owner"), { reason: "After the provider outage" }));
    expect(await t.owner`select topic, payload from outbox`).toEqual([{ topic: RECON_RUN_TOPIC, payload: { runId, requestedBy: admins.owner } }]);
    expect((await audits()).map((a) => [a.action, a.category, a.subject_id])).toEqual([["recon:run", "REC", runId]]);
    expect(code(await requestReconRun(deps(), caller("support"), { reason: "x" }))).toBe("ADMIN_FORBIDDEN");
  });

  it("a second Run now before the worker records the first is RECON_RUNNING with the first run's id", async () => {
    const { runId } = value(await requestReconRun(deps(), caller("owner"), { reason: "After the provider outage" }));
    const again = await requestReconRun(deps(), caller("operations"), { reason: "After the provider outage" });
    expect(code(again)).toBe("RECON_RUNNING");
    expect(detailOf(again)).toEqual({ runId });
    expect(await t.owner`select payload from outbox`).toEqual([{ payload: { runId, requestedBy: admins.owner } }]);
    expect((await audits()).map((a) => a.action)).toEqual(["recon:run"]);
  });

  it("two Run now clicks at once queue one run: the second waits on the first and is refused", async () => {
    // Hold the run-request lock (persistence's key) so both clicks are waiting on it before either reads.
    let release = () => {};
    const released = new Promise<void>((r) => (release = r));
    let held = () => {};
    const isHeld = new Promise<void>((r) => (held = r));
    probe ??= postgres(t.ownerUrl, { max: 2, onnotice: () => {} });
    const holder = probe.begin(async (q) => {
      await q`select pg_advisory_xact_lock(hashtextextended(${"recon:run-request"}, 0))`;
      held();
      await released;
    });
    await isHeld;
    const clicks = [requestReconRun(deps(), caller("owner"), { reason: "Run now" }), requestReconRun(deps(), caller("operations"), { reason: "Run now" })];
    // Both wait on the lock (bounded, so a missing lock fails the assertions below rather than hanging).
    for (let i = 0; i < 100; i++) {
      const [w] = await t.owner<{ n: number }[]>`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`;
      if ((w?.n ?? 0) >= 2) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    release();
    await holder;
    const outcomes = await Promise.all(clicks);
    expect(outcomes.map(code).sort()).toEqual(["RECON_RUNNING", "ok"]);
    const first = outcomes.find((o) => o.kind === "ok");
    const second = outcomes.find((o) => o.kind !== "ok");
    if (first?.kind !== "ok" || !second) throw new Error("one of each");
    expect(detailOf(second)).toEqual({ runId: first.value.runId });
    expect(await t.owner`select 1 from outbox`).toHaveLength(1);
    expect((await audits()).map((a) => a.action)).toEqual(["recon:run"]);
  });

  it("escalating a critical case logs recon.case_escalated at error level; a warn case logs it at info", async () => {
    const critical = await openCase("critical");
    const warn = await openCase("warn");
    expect(value(await escalateReconCase(deps(), caller("support", false), { serial: critical, reason: "Needs the founder" }))).toEqual({ status: "escalated" });
    expect(value(await escalateReconCase(deps(), caller("support", false), { serial: warn.toLowerCase(), reason: "Needs the founder" }))).toEqual({ status: "escalated" });
    expect(logged.filter((l) => l.event === "recon.case_escalated").map((l) => [l.level, l.fields?.["serial"]])).toEqual([["error", critical], ["info", warn]]);
    expect(code(await escalateReconCase(deps(), caller("support"), { serial: warn, reason: "Again" }))).toBe("CONFLICT");
    expect((await audits()).map((a) => [a.action, a.category, a.target])).toEqual([["recon:escalate", "REC", critical], ["recon:escalate", "REC", warn]]);
  });

  it("support can escalate but not resolve; a resolved case is final", async () => {
    const serial = await openCase("warn");
    expect(code(await resolveReconCase(deps(), caller("support"), { serial, reason: "Explained" }))).toBe("ADMIN_FORBIDDEN");
    expect(value(await resolveReconCase(deps(), caller("operations"), { serial, reason: "Explained by a late deposit" }))).toEqual({ status: "resolved" });
    expect(code(await resolveReconCase(deps(), caller("operations"), { serial, reason: "Again" }))).toBe("RECON_CASE_RESOLVED");
    expect(code(await escalateReconCase(deps(), caller("support"), { serial, reason: "Again" }))).toBe("RECON_CASE_RESOLVED");
    expect(code(await resolveReconCase(deps(), caller("operations"), { serial: "REC-0000", reason: "Explained" }))).toBe("NOT_FOUND");
    expect((await audits()).map((a) => a.action)).toEqual(["recon:resolve"]);
  });
});

describe("compliance cases", () => {
  it("case close refuses a not_me case", async () => {
    const notMe = newId();
    const daily = newId();
    await t.uow.run(async (r) => {
      await r.compliance.openCase({ id: notMe, userId: ADA, kind: "not_me", subjectId: newId(), openedAt: NOW });
      await r.compliance.openCase({ id: daily, userId: ADA, kind: "receive_over_threshold", subjectId: "2026-12-10", openedAt: NOW });
    });
    expect(code(await closeComplianceCase(deps(), caller("operations"), { caseId: notMe, reason: "Called the owner" }))).toBe("CONFLICT");
    expect(value(await closeComplianceCase(deps(), caller("operations"), { caseId: daily, reason: "Salary, checked" }))).toEqual({ status: "closed" });
    expect(code(await closeComplianceCase(deps(), caller("operations"), { caseId: daily, reason: "Again" }))).toBe("CONFLICT");
    expect(code(await closeComplianceCase(deps(), caller("operations"), { caseId: "nope", reason: "x" }))).toBe("NOT_FOUND");
    expect((await t.owner<{ kind: string; status: string }[]>`select kind, status from compliance_cases order by kind`)).toEqual([
      { kind: "not_me", status: "open" },
      { kind: "receive_over_threshold", status: "closed" },
    ]);
    expect((await audits()).map((a) => [a.action, a.category, a.subject_id])).toEqual([["case:close", "CASE", daily]]);
  });
});

describe("confirm contacts", () => {
  it("confirm contacts with a snapshot contact now taken is CONTACT_IN_USE", async () => {
    // A recovery replaced Ada's email; the old one is free, and Bob has since taken it.
    const change = newId();
    const at = new Date(NOW.getTime() - 5 * DAY);
    await t.uow.run((r) =>
      r.recovery.insertContactChange({
        id: change, userId: ADA, attemptId: newId(), oldContacts: [{ kind: "email", value: EMAIL }, { kind: "phone", value: "+2348011112222" }], newContact: { kind: "email", value: "thief@new.example" },
        notMeTokenSha256: createHash("sha256").update(notMeToken("secret-0123456789abcdef0123456789", change)).digest("hex"),
        notMeExpiresAt: new Date(at.getTime() + 30 * DAY), holdUntil: new Date(at.getTime() + DAY), createdAt: at,
      }),
    );
    await t.owner`update contacts set value = 'thief@new.example' where user_id = ${ADA} and kind = 'email'`;
    await t.owner`insert into contacts (kind, value, user_id) values ('email', ${EMAIL}, ${BOB})`;
    await t.owner`update users set frozen_at = ${NOW} where id = ${ADA}`;
    await t.uow.run((r) => r.compliance.openCase({ id: newId(), userId: ADA, kind: "not_me", subjectId: change, openedAt: NOW }));
    expect(code(await confirmContactsFromConsole(deps(), caller("operations"), { username: "ada", keep: { snapshotOf: change }, reason: "Called the owner" }))).toBe("ADMIN_FORBIDDEN");
    expect(code(await confirmContactsFromConsole(deps(), caller("owner"), { username: "ada", keep: { snapshotOf: change }, reason: "Called the owner" }))).toBe("CONTACT_IN_USE");
    expect(code(await confirmContactsFromConsole(deps(), caller("owner"), { username: "ada", keep: { snapshotOf: newId() }, reason: "Called the owner" }))).toBe("VALIDATION");
    expect(await frozenAt()).not.toBeNull();
    // Only the reads of the refusals.
    expect((await audits()).map((a) => [a.action, a.admin_id])).toEqual([["unfreeze:read-contacts", admins.owner], ["unfreeze:read-contacts", admins.owner]]);
    expect(code(await confirmContactsFromConsole(deps(), caller("owner"), { username: "bob", keep: "current", reason: "Called the owner" }))).toBe("NOT_FROZEN");
  });
});
