import { FixedClock } from "@settle/fakes";
import { newId } from "@settle/contracts";
import { createDb, createUnitOfWork, type Db } from "@settle/persistence";
import { testCipher, useTestDb } from "@settle/persistence/testing";
import type { Logger, UnitOfWork } from "@settle/ports";
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { checkNote, notMeToken } from "../compliance/notices.js";
import { issueSession } from "../identity/issue.js";
import { notMe } from "./notMe.js";
import { confirmContacts, confirmContactsRead, dryRunUnfreeze, unfreezeUser, userChain } from "./unfreeze.js";

const t = useTestDb();
const NOW = new Date("2026-12-08T10:00:00Z");
const DAY = 86_400_000;
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const BOB = "0192f0a0-0000-7000-8000-0000000000b2";
const SECRET = "not-me-token-secret-0123456789abcdef";
const ACTOR = { actor: "ops-cli:tester" };
const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => quiet };
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: true, tier2Enabled: true, tier3Enabled: true, recoveryEnabled: true, tier2RequiresBvn: true };
const OWNER = [
  { kind: "email", value: "ada@example.com" },
  { kind: "phone", value: "+2348011112222" },
];
const T_EMAIL = { kind: "email" as const, value: "thief@new.example" };
const T_PHONE = { kind: "phone" as const, value: "+2348099999999" };

/** Unfreezing, releasing and auditing an unfreeze are the owner's (ops) only: these tests run as the owner. */
let ownerDb: Db | undefined;
let owner: UnitOfWork;
const deps = () => ({ uow: owner, clock: new FixedClock(NOW) });

async function config(kind: string, value: unknown) {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, 1, ${t.owner.json(value as never)}, '1970-01-01', 'seed', 'test')`;
}

beforeEach(async () => {
  ownerDb ??= createDb(t.ownerUrl, { max: 2 });
  owner = createUnitOfWork(ownerDb, { cipher: testCipher(), log: quiet });
  await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada', 'ready', 2), (${BOB}, 'bob', 'Bob', 'ready', 1)`;
  await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA}), ('phone', '+2348011112222', ${ADA})`;
  await config("limit_tiers", LIMITS);
  await config("feature_flags", FLAGS);
  await config("risk_settings", RISK);
});

afterAll(async () => {
  await ownerDb?.$client.end();
});

const contacts = () => t.owner<{ kind: string; value: string }[]>`select kind, value from contacts where user_id = ${ADA} order by kind`;
const audits = () => t.owner<{ actor: string; action: string; subject_id: string; note: string | null }[]>`select actor, action, subject_id, note from ops_audit order by at, id`;
const frozenAt = async () => (await t.owner<{ frozen_at: Date | null }[]>`select frozen_at from users where id = ${ADA}`)[0]?.frozen_at;
const undoneAt = async (id: string) => (await t.owner<{ undone_at: Date | null }[]>`select undone_at from contact_changes where id = ${id}`)[0]?.undone_at;
const stepOf = async (id: string) => (await t.owner<{ step: string }[]>`select step from recovery_attempts where id = ${id}`)[0]?.step;
const liveSessions = async () => (await t.owner<{ n: number }[]>`select count(*)::int as n from sessions where user_id = ${ADA} and revoked_at is null`)[0]?.n;
const casesOf = () => t.owner<{ kind: string; status: string }[]>`select kind, status from compliance_cases where user_id = ${ADA} order by opened_at, id`;
const freeze = () => t.owner`update users set frozen_at = ${NOW.toISOString()} where id = ${ADA}`;

/** What a completed recovery leaves, as `completeRecovery` writes it: the snapshot is every contact the account has now. */
async function recovered(daysAgo: number, contact: { kind: "email" | "phone"; value: string }): Promise<string> {
  const id = newId();
  const at = new Date(NOW.getTime() - daysAgo * DAY);
  const snapshot = (await contacts()).map((c) => ({ kind: c.kind as "email" | "phone", value: c.value }));
  await t.uow.run((r) =>
    r.recovery.insertContactChange({
      id, userId: ADA, attemptId: newId(), oldContacts: snapshot, newContact: contact,
      notMeTokenSha256: createHash("sha256").update(notMeToken(SECRET, id)).digest("hex"),
      notMeExpiresAt: new Date(at.getTime() + 30 * DAY), holdUntil: new Date(at.getTime() + DAY), createdAt: at,
    }),
  );
  await t.owner`update contacts set value = ${contact.value} where user_id = ${ADA} and kind = ${contact.kind}`;
  return id;
}

/** "It wasn't me" pressed on a change's link `daysAgo` days before NOW, through the app's own `notMe`. */
async function press(changeId: string, daysAgo: number): Promise<void> {
  const clock = new FixedClock(new Date(NOW.getTime() - daysAgo * DAY));
  expect(await notMe({ uow: t.uow, clock, log: quiet }, { token: notMeToken(SECRET, changeId) })).toMatchObject({ kind: "ok", value: { frozen: true } });
}

/** A recovery of Ada held at awaiting_review. */
async function held(): Promise<string> {
  const attemptId = newId();
  await t.uow.run(async (r) => {
    await r.recovery.insertAttempt({ id: attemptId, tokenSha256: attemptId.replace(/-/g, "").padEnd(64, "0"), expiresAt: new Date(NOW.getTime() + 1_800_000), createdAt: NOW });
    await r.recovery.advanceAttempt(attemptId, "bank", { userId: ADA, step: "awaiting_review", identityPassedAt: NOW, newContact: { kind: "phone", value: "+2348055555555" } });
  });
  return attemptId;
}

const session = () => t.uow.run((r) => issueSession(r, { bytes: (n) => new Uint8Array(randomBytes(n)), digits: () => "0" }, { userId: ADA, userAgent: "test", now: NOW }));

describe("checkNote", () => {
  it("checkNote returns required, too_long and pii codes", () => {
    expect(checkNote(undefined)).toEqual({ error: "required" });
    expect(checkNote("   ")).toEqual({ error: "required" });
    expect(checkNote("x".repeat(501))).toEqual({ error: "too_long" });
    expect(checkNote(` ${"x".repeat(500)} `)).toEqual({ note: "x".repeat(500) });
    for (const n of ["BVN 223 4567 8901 checked", "called +2348031234567", "acct 0123456789"]) expect(checkNote(n), n).toEqual({ error: "pii", kind: "number" });
    for (const n of ["born 1990-03-12", "dob 12/03/1990", "born 12 March 1990"]) expect(checkNote(n), n).toEqual({ error: "pii", kind: "date" });
    expect(checkNote("wrote to ada@example.com")).toEqual({ error: "pii", kind: "email" });
    expect(checkNote(`  check ${ADA} was a namesake `)).toEqual({ note: `check ${ADA} was a namesake` });
  });
});

describe("lastAuditAt", () => {
  it("lastAuditAt matches the action exactly", async () => {
    const tenDays = new Date(NOW.getTime() - 10 * DAY);
    await t.owner`insert into ops_audit (id, at, actor, action, subject_id, note) values
      (${newId()}, ${tenDays.toISOString()}, 'ops-cli:x', 'unfreeze', ${ADA}, 'n'),
      (${newId()}, ${new Date(NOW.getTime() - DAY).toISOString()}, 'ops-cli:x', 'unfreeze:read-contacts', ${ADA}, 'n')`;
    expect(await owner.run((r) => r.compliance.lastAuditAt("unfreeze", ADA))).toEqual(tenDays);
    expect(await owner.run((r) => r.compliance.lastAuditAt("unfreeze", BOB))).toBeNull();
    expect(await owner.run((r) => r.compliance.lastAuditAt("unfree", ADA))).toBeNull();
    // A press 5 days ago, after the last unfreeze: the later read row does not move `since`, so it still seeds.
    const t1 = await recovered(6, T_EMAIL);
    await press(t1, 5);
    const { chain } = await owner.run((r) => userChain(r, ADA, NOW));
    expect(chain.chain.map((c) => c.id)).toEqual([t1]);
  });
});

describe("dryRunUnfreeze", () => {
  it("the dry run audits the read when the only change is outside the window", async () => {
    await recovered(40, T_EMAIL); // live, never pressed: nothing seeds the chain
    await freeze();
    const run = await dryRunUnfreeze(deps(), { userId: ADA, actor: ACTOR, note: "before calling the owner" });
    expect(run.lines).toEqual([]);
    expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "unfreeze:read-contacts", subject_id: ADA, note: "before calling the owner" }]);
  });

  it("a user with no change at all is read without an audit", async () => {
    await freeze();
    const attempt = await held();
    const run = await dryRunUnfreeze(deps(), { userId: ADA, actor: ACTOR, note: "before calling the owner" });
    expect(run).toEqual({ lines: [], held: [expect.objectContaining({ id: attempt, route: "identity" })] });
    expect(await audits()).toEqual([]);
  });
});

describe("unfreezeUser", () => {
  it("unfreezeUser refuses a live chain and changes nothing but the read audit", async () => {
    const t1 = await recovered(5, T_EMAIL);
    const t2 = await recovered(3, T_PHONE);
    await press(t2, 2);
    const attempt = await held();
    const out = await unfreezeUser(deps(), { userId: ADA, actor: ACTOR, note: "called the owner", release: [] });
    expect(out).toMatchObject({ kind: "refused", opened: true });
    expect(out.kind === "refused" && out.lines).toEqual([
      "the account still carries a contact a recovery installed; these changes are still live, newest first:",
      `  change ${t1} made ${new Date(NOW.getTime() - 5 * DAY).toISOString()} new email t···@new.example link works`,
      "the owner presses these links, newest first, then run this again",
    ]);
    expect(await frozenAt()).not.toBeNull();
    expect(await stepOf(attempt)).toBe("awaiting_review");
    expect(await casesOf()).toEqual([{ kind: "not_me", status: "open" }]);
    expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "unfreeze:read-contacts", subject_id: ADA, note: "called the owner" }]);
  });

  it("a user who is not frozen answers not_frozen and nothing is written", async () => {
    expect(await unfreezeUser(deps(), { userId: ADA, actor: ACTOR, note: "x", release: [] })).toEqual({ kind: "not_frozen" });
    expect(await audits()).toEqual([]);
  });
});

describe("the console's actor (Task 11)", () => {
  it("confirmContacts runs as settle_admin_login and every row carries the admin, request, auth and the action's category", async () => {
    const t1 = await recovered(5, T_EMAIL);
    const t2 = await recovered(3, T_PHONE);
    await press(t2, 2);
    const ADMIN = "0192f0a0-0000-7000-8000-0000000000c1";
    const actor = { actor: `admin:${ADMIN}`, adminId: ADMIN, requestId: "req-1", auth: "platform" };
    const out = await confirmContacts({ uow: t.adminUow, clock: new FixedClock(NOW) }, { userId: ADA, keep: { snapshotOf: t1 }, actor, note: "called the owner" });
    expect(out).toMatchObject({ kind: "done" });
    expect(await t.owner`select action, admin_id, request_id, auth, category from ops_audit order by at, id`).toEqual([
      { action: "contacts:confirm", admin_id: ADMIN, request_id: "req-1", auth: "platform", category: "USR" },
      { action: "unfreeze", admin_id: ADMIN, request_id: "req-1", auth: "platform", category: "USR" },
    ]);
  });

  it("the CLI's actor gets each action's category; an actor's own category wins", async () => {
    await recovered(5, T_EMAIL);
    await confirmContactsRead(deps(), { userId: ADA, actor: ACTOR, note: "before calling" });
    await confirmContactsRead(deps(), { userId: ADA, actor: { ...ACTOR, category: "CASE" }, note: "again" });
    expect(await t.owner`select actor, category, admin_id from ops_audit order by note`).toEqual([
      { actor: "ops-cli:tester", category: "CASE", admin_id: null },
      { actor: "ops-cli:tester", category: "PII", admin_id: null },
    ]);
  });
});

describe("confirmContacts", () => {
  it("confirmContacts restores the chosen snapshot, revokes sessions, undoes live changes, ends held recoveries and unfreezes in one transaction", async () => {
    const t1 = await recovered(5, T_EMAIL);
    const t2 = await recovered(3, T_PHONE);
    await press(t2, 2); // restores T2's snapshot, the attacker email included; T1 is still live
    expect(await contacts()).toEqual([T_EMAIL, OWNER[1]]);
    const attempt = await held();
    await session();
    await session();
    const out = await confirmContacts(deps(), { userId: ADA, keep: { snapshotOf: t1 }, actor: ACTOR, note: "called the owner on the snapshot" });
    expect(out).toEqual({ kind: "done", revoked: 2, undone: 1, ended: 1 });
    expect(await contacts()).toEqual(OWNER);
    expect(await liveSessions()).toBe(0);
    expect(await undoneAt(t1)).toEqual(NOW);
    expect(await stepOf(attempt)).toBe("dead");
    expect(await frozenAt()).toBeNull();
    expect(await casesOf()).toEqual([{ kind: "not_me", status: "closed" }]);
    expect(await audits()).toEqual([
      { actor: "ops-cli:tester", action: "contacts:confirm", subject_id: ADA, note: `kept ${t1}: called the owner on the snapshot` },
      { actor: "ops-cli:tester", action: "unfreeze", subject_id: ADA, note: "called the owner on the snapshot" },
    ]);
  });

  it("after confirmContacts the next unfreeze chain starts empty", async () => {
    const t1 = await recovered(5, T_EMAIL);
    const t2 = await recovered(3, T_PHONE);
    await press(t2, 2);
    expect(await confirmContacts(deps(), { userId: ADA, keep: { snapshotOf: t1 }, actor: ACTOR, note: "called the owner" })).toMatchObject({ kind: "done" });
    const { chain, opened } = await owner.run((r) => userChain(r, ADA, NOW));
    expect(opened).toBe(true);
    expect(chain.chain).toEqual([]);
    expect(chain.clean).toBe(true);
    // Frozen again for another reason: unfreeze is not blocked by the settled incident.
    await freeze();
    expect(await unfreezeUser(deps(), { userId: ADA, actor: ACTOR, note: "the other matter is settled", release: [] })).toMatchObject({ kind: "done" });
  });

  it("confirmContacts with a change outside the chain is refused not_in_chain", async () => {
    // An old incident, settled by an unfreeze, then a new one.
    const old = await recovered(100, { kind: "phone", value: "+2348077777777" });
    await press(old, 99);
    const settled = new Date(NOW.getTime() - 98 * DAY);
    for (const c of await t.uow.run((r) => r.compliance.openCasesOf(ADA))) await t.uow.run((r) => r.compliance.closeCase(c.id, "ops-cli:x", "settled", settled));
    await t.owner`insert into ops_audit (id, at, actor, action, subject_id, note) values (${newId()}, ${new Date(NOW.getTime() - 98 * DAY).toISOString()}, 'ops-cli:x', 'unfreeze', ${ADA}, 'n')`;
    await t.owner`update users set frozen_at = null where id = ${ADA}`;
    const t2 = await recovered(3, T_PHONE);
    await press(t2, 2);
    const before = await contacts();
    for (const snapshotOf of [old, newId()]) {
      expect(await confirmContacts(deps(), { userId: ADA, keep: { snapshotOf }, actor: ACTOR, note: "called the owner" }), snapshotOf).toEqual({ kind: "refused", reason: "not_in_chain" });
    }
    expect(await contacts()).toEqual(before);
    expect(await frozenAt()).not.toBeNull();
    // Only the reads: each refusal opened the user's changes.
    expect((await audits()).map((a) => a.action)).toEqual(["unfreeze", "unfreeze:read-contacts", "unfreeze:read-contacts"]);
  });

  it("confirmContacts rolls back when a snapshot contact now belongs to another user", async () => {
    const t1 = await recovered(5, T_EMAIL); // the owner's email is free from here
    await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${BOB})`;
    await freeze();
    await t.uow.run((r) => r.compliance.openCase({ id: newId(), userId: ADA, kind: "not_me", subjectId: t1, openedAt: NOW }));
    const attempt = await held();
    await session();
    const out = await confirmContacts(deps(), { userId: ADA, keep: { snapshotOf: t1 }, actor: ACTOR, note: "called the owner" });
    expect(out).toEqual({ kind: "refused", reason: "contact_taken" });
    expect(await contacts()).toEqual([T_EMAIL, OWNER[1]]);
    expect(await liveSessions()).toBe(1);
    expect(await undoneAt(t1)).toBeNull();
    expect(await stepOf(attempt)).toBe("awaiting_review");
    expect(await frozenAt()).not.toBeNull();
    expect(await casesOf()).toEqual([{ kind: "not_me", status: "open" }]);
    expect((await audits()).map((a) => a.action)).toEqual(["unfreeze:read-contacts"]);
  });

  it("confirmContacts --current keeps the contacts and still unfreezes", async () => {
    const t1 = await recovered(5, T_EMAIL);
    const t2 = await recovered(3, T_PHONE);
    await press(t2, 2);
    await session();
    const out = await confirmContacts(deps(), { userId: ADA, keep: "current", actor: ACTOR, note: "the owner confirmed the email" });
    expect(out).toEqual({ kind: "done", revoked: 1, undone: 1, ended: 0 });
    expect(await contacts()).toEqual([T_EMAIL, OWNER[1]]);
    expect(await undoneAt(t1)).toEqual(NOW);
    expect(await frozenAt()).toBeNull();
    expect(await audits()).toEqual([
      { actor: "ops-cli:tester", action: "contacts:confirm", subject_id: ADA, note: "kept current: the owner confirmed the email" },
      { actor: "ops-cli:tester", action: "unfreeze", subject_id: ADA, note: "the owner confirmed the email" },
    ]);
  });

  it("the contacts:confirm note keeps the change id and stays within 500 characters, however long the reason", async () => {
    const t1 = await recovered(5, T_EMAIL);
    const t2 = await recovered(3, T_PHONE);
    await press(t2, 2);
    const reason = "r".repeat(500);
    expect(await confirmContacts(deps(), { userId: ADA, keep: { snapshotOf: t1 }, actor: ACTOR, note: reason })).toMatchObject({ kind: "done" });
    const [confirm, unfreeze] = await audits();
    expect(confirm?.action).toBe("contacts:confirm");
    expect(confirm?.note?.startsWith(`kept ${t1}: r`)).toBe(true);
    expect(confirm?.note?.length).toBeLessThanOrEqual(500);
    expect(unfreeze).toMatchObject({ action: "unfreeze", note: reason });
  });

  it("the read before a confirm is audited as contacts:read, which audited never takes for a confirm", async () => {
    const t1 = await recovered(5, T_EMAIL);
    await freeze();
    await t.uow.run((r) => r.compliance.openCase({ id: newId(), userId: ADA, kind: "not_me", subjectId: t1, openedAt: NOW }));
    const other = newId();
    const lines = await confirmContactsRead(deps(), { userId: ADA, actor: ACTOR, note: "before calling the owner", snapshotOf: other });
    expect(lines).toContain(`change ${other} is not in the chain; --yes would refuse`);
    expect(await confirmContactsRead(deps(), { userId: ADA, actor: ACTOR, note: "before calling the owner", snapshotOf: t1 })).not.toContain(`change ${t1} is not in the chain; --yes would refuse`);
    expect((await audits()).map((a) => a.action)).toEqual(["contacts:read", "contacts:read"]);
    expect(await owner.run((r) => r.compliance.audited("contacts:confirm", ADA))).toBe(false);
  });

  it("confirmContacts on a user who is not frozen is refused", async () => {
    await session();
    expect(await confirmContacts(deps(), { userId: ADA, keep: "current", actor: ACTOR, note: "x" })).toEqual({ kind: "refused", reason: "not_frozen" });
    expect(await liveSessions()).toBe(1);
    expect(await audits()).toEqual([]);
  });
});

describe("the notice that money can leave again", () => {
  const notices = () => t.owner<{ payload: unknown }[]>`select payload from outbox where payload ->> 'template' = 'account_unfrozen' order by created_at, id`;
  const pushes = () => t.owner<{ payload: { event: string; userId: string } }[]>`select payload from outbox where topic = 'notify.push' order by created_at, id`;
  const unfreeze = (uow: UnitOfWork = owner) => unfreezeUser({ uow, clock: new FixedClock(NOW) }, { userId: ADA, actor: ACTOR, note: "called the owner", release: [] });
  async function device(): Promise<void> {
    await session();
    const [s] = await t.owner<{ id: string }[]>`select id from sessions where user_id = ${ADA}`;
    await owner.run((r) => r.push.save({ userId: ADA, sessionId: s?.id ?? "", endpoint: "https://fcm.googleapis.com/fcm/send/ada", p256dh: "p", auth: "a", now: NOW }, 10));
  }

  it("is queued once for each unfreeze, by email with ids only, and by push", async () => {
    await device();
    await freeze();
    expect(await unfreeze()).toMatchObject({ kind: "done" });
    expect((await notices()).map((n) => n.payload)).toEqual([{ template: "account_unfrozen", userId: ADA, channel: "email" }]);
    expect((await pushes()).map((n) => [n.payload.event, n.payload.userId])).toEqual([["unfrozen", ADA]]);
    expect(await unfreeze()).toEqual({ kind: "not_frozen" });
    expect(await notices()).toHaveLength(1);
    await freeze();
    await unfreeze();
    expect(await notices()).toHaveLength(2);
    expect(await pushes()).toHaveLength(2);
  });

  it("is queued by confirmContacts too", async () => {
    await freeze();
    expect(await confirmContacts(deps(), { userId: ADA, keep: "current", actor: ACTOR, note: "called the owner" })).toMatchObject({ kind: "done" });
    expect(await notices()).toHaveLength(1);
  });

  it("is not queued for an account that was not frozen", async () => {
    expect(await unfreeze()).toEqual({ kind: "not_frozen" });
    expect(await notices()).toEqual([]);
  });

  it("is not queued while another hold still stops money leaving", async () => {
    await device();
    await freeze();
    await t.owner`update users set money_out_locked_until = ${new Date(NOW.getTime() + 60_000).toISOString()} where id = ${ADA}`;
    expect(await unfreeze()).toMatchObject({ kind: "done" });
    expect(await notices()).toEqual([]);
    expect(await pushes()).toEqual([]);
  });

  it("goes by SMS to someone with no email address", async () => {
    await t.owner`delete from contacts where user_id = ${ADA} and kind = 'email'`;
    await freeze();
    await unfreeze();
    expect((await notices()).map((n) => n.payload)).toEqual([{ template: "account_unfrozen", userId: ADA, channel: "sms" }]);
  });

  it("goes with the unfreeze or not at all", async () => {
    await device();
    await freeze();
    const failing: UnitOfWork = { run: (fn) => owner.run(async (r) => { await fn(r); throw new Error("the commit is lost"); }) };
    await expect(unfreeze(failing)).rejects.toThrow("the commit is lost");
    expect(await frozenAt()).not.toBeNull();
    expect(await notices()).toEqual([]);
    expect(await pushes()).toEqual([]);
  });
});
