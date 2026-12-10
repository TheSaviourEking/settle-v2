import { randomUUID } from "node:crypto";
import { newId, usd } from "@settle/contracts";
import { adjustmentEntry, holder, userAvailable, type AdjustmentSpec } from "@settle/domain";
import type { Repos } from "@settle/ports";
import postgres from "postgres";
import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "./migrate.js";
import { ADMIN_LOGIN, ADMIN_LOGIN_PASSWORD } from "./test/config.js";
import { useTestDb } from "./test/harness.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const ADMIN = "0192f0a0-0000-7000-8000-0000000000a1";
const CHECKER = "0192f0a0-0000-7000-8000-0000000000a2";
const NOW = new Date("2026-12-10T10:00:00Z");
const HOLDER = holder("fake", "acc1", "USDC");
const credit: AdjustmentSpec = { template: "credit_user", userId: ADA, holderKey: HOLDER, amount: usd(5_000_000n) };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true };
const ADMIN_TABLES = ["admins", "admin_passkeys", "admin_sessions", "admin_invites", "webauthn_challenges", "admin_notes"] as const;

/** The SQLSTATE of a failure (drizzle wraps the driver's error in `cause`), else "ok". */
async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string }; message?: string };
    return err.cause?.code ?? err.code ?? `no code: ${err.message ?? String(e)}`;
  }
  return "ok";
}

async function dbError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as { cause?: { message?: string } }).cause?.message ?? (e as Error).message;
  }
  return "no error";
}

/** Raised to roll a probe's transaction back once its statements ran. */
class Rollback extends Error {}
/** Runs `fn` as settle_admin_login in a transaction that is always rolled back. */
async function probeAsAdmin(fn: (r: Repos) => Promise<void>): Promise<void> {
  await t.adminUow
    .run(async (r) => {
      await fn(r);
      throw new Rollback();
    })
    .catch((e: unknown) => {
      if (!(e instanceof Rollback)) throw e;
    });
}

const auditRow = (action: string) => ({ id: randomUUID(), at: NOW.toISOString(), actor: "x", action, subject_id: ADA, note: null });

async function heldAttempt(): Promise<string> {
  const id = randomUUID();
  await t.owner`insert into recovery_attempts (id, token_sha256, user_id, step, expires_at, created_at)
    values (${id}, ${randomUUID()}, ${ADA}, 'awaiting_review', ${new Date(NOW.getTime() + 3_600_000)}, ${NOW})`;
  return id;
}

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name, frozen_at) values (${ADA}, 'ada', 'Ada', ${NOW})`;
  await t.owner`insert into contacts (user_id, kind, value) values (${ADA}, 'email', 'ada@example.com')`;
});

describe("migration 0037: settle_admin and settle_privileged", () => {
  it("migrate creates settle_admin_login with its password", async () => {
    const roles = await t.owner<{ rolname: string; rolcanlogin: boolean }[]>`
      select rolname, rolcanlogin from pg_roles where rolname in ('settle_admin', 'settle_admin_login') order by rolname`;
    expect(roles).toEqual([
      { rolname: "settle_admin", rolcanlogin: false },
      { rolname: "settle_admin_login", rolcanlogin: true },
    ]);
    const [m] = await t.owner<{ admin: boolean; app: boolean; adminViaApp: boolean }[]>`
      select pg_has_role('settle_admin_login', 'settle_admin', 'MEMBER') as admin,
             pg_has_role('settle_admin_login', 'settle_app', 'MEMBER') as app,
             pg_has_role('settle_app_login', 'settle_admin', 'MEMBER') as "adminViaApp"`;
    // The admin login holds the app's privileges through settle_admin; the app login never holds the admin's.
    expect(m).toEqual({ admin: true, app: true, adminViaApp: false });
    expect(await t.adminDb.$client`select current_user as u`).toEqual([{ u: ADMIN_LOGIN }]);

    // A run with another password and login role name sets that role's password, as for the app login.
    const role = "settle_admin_login_rotation_test";
    try {
      await migrate(t.ownerUrl, { appPassword: "unused", loginRole: "settle_app_login_rotation_test", adminPassword: "admin-first", adminLoginRole: role });
      const u = new URL(t.ownerUrl);
      u.username = role;
      u.password = "admin-first";
      const sql = postgres(u.toString(), { max: 1, onnotice: () => {} });
      try {
        expect(await sql`select pg_has_role(current_user, 'settle_admin', 'MEMBER') as m`).toEqual([{ m: true }]);
      } finally {
        await sql.end();
      }
    } finally {
      await t.owner.unsafe(`drop role if exists ${role}`);
      await t.owner.unsafe(`drop role if exists settle_app_login_rotation_test`);
    }
    expect(ADMIN_LOGIN_PASSWORD).not.toBe("");
  });

  it("the three owner guards use settle_privileged(TG_RELID)", async () => {
    const defs = await t.owner<{ name: string; def: string }[]>`
      select p.proname as name, pg_get_functiondef(p.oid) as def from pg_proc p
      where p.proname in ('users_money_out_guard', 'ops_audit_unfreeze_owner_only', 'recovery_attempts_release_guard') order by 1`;
    expect(defs.map((d) => d.name)).toEqual(["ops_audit_unfreeze_owner_only", "recovery_attempts_release_guard", "users_money_out_guard"]);
    for (const d of defs) {
      expect(d.def, d.name).toContain("settle_privileged(TG_RELID)");
      expect(d.def, d.name).not.toContain("relowner");
    }
    const [fn] = await t.owner<{ sig: string }[]>`select 'settle_privileged(oid)'::regprocedure::text as sig`;
    expect(fn?.sig).toBe("settle_privileged(oid)");

    // An admin-login update passes each guard; an app-login update is still refused.
    const attempt = await heldAttempt();
    expect(await codeOf(t.adminDb.$client`update users set frozen_at = null where id = ${ADA}`)).toBe("ok");
    expect(await codeOf(t.adminDb.$client`insert into ops_audit ${t.adminDb.$client(auditRow("unfreeze"))}`)).toBe("ok");
    expect(await codeOf(t.adminDb.$client`update recovery_attempts set released_at = ${NOW.toISOString()} where id = ${attempt}`)).toBe("ok");

    await t.owner`update users set frozen_at = ${NOW} where id = ${ADA}`;
    const other = await heldAttempt();
    expect(await dbError(t.db.$client`update users set frozen_at = null where id = ${ADA}`)).toMatch(/only ops can unfreeze/);
    expect(await dbError(t.db.$client`insert into ops_audit ${t.db.$client(auditRow("unfreeze"))}`)).toMatch(/only ops can audit an unfreeze/);
    expect(await dbError(t.db.$client`update recovery_attempts set released_at = ${NOW.toISOString()} where id = ${other}`)).toMatch(/permission denied|only ops can release/);
    // The owner still passes (the ops CLI).
    expect(await codeOf(t.owner`update users set frozen_at = null where id = ${ADA}`)).toBe("ok");
  });

  it("the admin login can unfreeze and audit an unfreeze; the app login still cannot", async () => {
    expect(await dbError(t.uow.run((r) => r.accounts.setFrozen(ADA, null)))).toMatch(/only ops can unfreeze/);
    expect(await dbError(t.uow.run((r) => r.compliance.audit({ at: NOW, actor: "x", action: "unfreeze", subjectId: ADA, note: "n" })))).toMatch(/only ops can audit an unfreeze/);
    await t.adminUow.run(async (r) => {
      expect(await r.accounts.setFrozen(ADA, null)).toBe(true);
      await r.compliance.audit({ at: NOW, actor: `admin:${ADMIN}`, action: "unfreeze", subjectId: ADA, note: "called the owner", adminId: ADMIN, category: "USR", requestId: "req-1", auth: "platform" });
    });
    expect(await t.owner`select frozen_at from users where id = ${ADA}`).toEqual([{ frozen_at: null }]);
    expect(await t.owner`select action, admin_id from ops_audit`).toEqual([{ action: "unfreeze", admin_id: ADMIN }]);
  });

  it("the admin login can insert a config version; the app login cannot", async () => {
    const insert = (r: Repos) => r.config.insert("feature_flags", FLAGS, { effectiveFrom: NOW, actor: `admin:${ADMIN}`, reason: "test", now: NOW });
    expect(await codeOf(t.uow.run(insert))).toBe("42501");
    const { version } = await t.adminUow.run(insert);
    expect(version).toBe(1);
    // Still append-only for the admin role.
    expect(await codeOf(t.adminDb.$client`update config_versions set reason = 'x' where kind = 'feature_flags'`)).toBe("42501");
    expect(await codeOf(t.adminDb.$client`delete from config_versions where kind = 'feature_flags'`)).toBe("42501");
  });

  it("the app login cannot read admin tables", async () => {
    for (const table of ADMIN_TABLES) {
      expect(await codeOf(t.db.$client.unsafe(`select 1 from ${table} limit 1`)), table).toBe("42501");
      expect(await codeOf(t.adminDb.$client.unsafe(`select 1 from ${table} limit 1`)), table).toBe("ok");
    }
    const [grants] = await t.owner<{ n: number }[]>`
      select count(*)::int as n from information_schema.role_table_grants
      where grantee in ('settle_app', 'PUBLIC') and table_name = any(${[...ADMIN_TABLES]})`;
    expect(grants?.n).toBe(0);
  });

  it("ops_audit takes the new columns and CLI rows without them", async () => {
    await t.uow.run((r) => r.compliance.audit({ at: NOW, actor: "ops-cli:tester", action: "kyc:decide", subjectId: ADA, note: "cli" }));
    await t.adminUow.run((r) =>
      r.compliance.audit({
        at: NOW, actor: `admin:${ADMIN}`, action: "config:fee_schedule", subjectId: "fee_schedule", note: "raise", adminId: ADMIN,
        category: "FEE", target: "Cash-out fee", before: "0.80%", after: "0.90%", requestId: "req-2", auth: "cross-platform",
      }),
    );
    const rows = await t.owner`select actor, admin_id, category, target, before, after, request_id, auth from ops_audit order by actor`;
    expect(rows).toEqual([
      { actor: `admin:${ADMIN}`, admin_id: ADMIN, category: "FEE", target: "Cash-out fee", before: "0.80%", after: "0.90%", request_id: "req-2", auth: "cross-platform" },
      { actor: "ops-cli:tester", admin_id: null, category: null, target: null, before: null, after: null, request_id: null, auth: null },
    ]);
    expect(await dbError(t.owner`insert into ops_audit ${t.owner({ ...auditRow("x"), category: "OTHER" })}`)).toMatch(/check constraint/);
  });

  it("the app login reads only the CLI columns of ops_audit; the admin login reads them all", async () => {
    await t.adminUow.run((r) =>
      r.compliance.audit({ at: NOW, actor: `admin:${ADMIN}`, action: "pii:reveal:email", subjectId: ADA, note: "n", adminId: ADMIN, category: "PII", before: "b", after: "a", requestId: "req", auth: "platform" }),
    );
    for (const col of ["admin_id", "category", "target", "before", "after", "request_id", "auth"]) {
      expect(await codeOf(t.db.$client.unsafe(`select ${col} from ops_audit`)), col).toBe("42501");
    }
    expect(await codeOf(t.db.$client`select * from ops_audit`)).toBe("42501");
    expect(await codeOf(t.db.$client`select id, at, actor, action, subject_id, note from ops_audit`)).toBe("ok");
    // The app's read paths still work as the app login.
    expect(await t.uow.run((r) => r.compliance.audited("pii:reveal", ADA))).toBe(true);
    expect(await t.uow.run((r) => r.compliance.lastAuditAt("pii:reveal:email", ADA))).toEqual(NOW);
    await t.uow.run((r) => r.compliance.audit({ at: NOW, actor: "ops-cli:t", action: "kyc:decide", subjectId: ADA, note: null }));
    const all = await t.adminDb.$client`select admin_id, category, before, after, request_id, auth from ops_audit where admin_id is not null`;
    expect(all).toEqual([{ admin_id: ADMIN, category: "PII", before: "b", after: "a", request_id: "req", auth: "platform" }]);
  });

  it("an admin is never deleted, not even by the admin login", async () => {
    await t.owner`insert into admins (id, email, name, role, status, created_at) values (${ADMIN}, 'ops@settle.test', 'Ops', 'owner', 'active', ${NOW})`;
    expect(await codeOf(t.adminDb.$client`delete from admins where id = ${ADMIN}`)).toBe("42501");
    expect(await codeOf(t.db.$client`delete from admins where id = ${ADMIN}`)).toBe("42501");
    expect(await codeOf(t.adminDb.$client`update admins set status = 'disabled' where id = ${ADMIN}`)).toBe("ok");
  });

  it("the admin login can release a held recovery; the app login cannot", async () => {
    const id = await heldAttempt();
    expect(await dbError(t.uow.run((r) => r.recovery.releaseAttempt(id, NOW)))).toMatch(/permission denied|only ops can release/);
    expect(await t.adminUow.run((r) => r.recovery.releaseAttempt(id, NOW))).toBe(true);
    expect(await t.owner`select released_at from recovery_attempts where id = ${id}`).toEqual([{ released_at: NOW }]);
  });

  it("admin notes are append-only", async () => {
    await t.owner`insert into admins (id, email, name, role, status, created_at) values (${ADMIN}, 'ops@settle.test', 'Ops', 'owner', 'active', ${NOW})`;
    const id = newId();
    await t.adminUow.run((r) => r.admin.insertNote({ id, userId: ADA, adminId: ADMIN, text: "called, all fine", createdAt: NOW }));
    expect(await codeOf(t.adminDb.$client`update admin_notes set text = 'edited' where id = ${id}`)).toBe("42501");
    expect(await codeOf(t.adminDb.$client`delete from admin_notes where id = ${id}`)).toBe("42501");
    // The owner too: a trigger, not only a missing grant.
    expect(await dbError(t.owner`update admin_notes set text = 'edited' where id = ${id}`)).toMatch(/append-only/);
    expect(await dbError(t.owner`delete from admin_notes where id = ${id}`)).toMatch(/append-only/);
    expect(await dbError(t.owner`truncate admin_notes`)).toMatch(/append-only/);
    // At most 500 characters, and never empty.
    expect(await dbError(t.adminUow.run((r) => r.admin.insertNote({ id: newId(), userId: ADA, adminId: ADMIN, text: "x".repeat(501), createdAt: NOW })))).toMatch(/check constraint/);
    expect(await dbError(t.adminUow.run((r) => r.admin.insertNote({ id: newId(), userId: ADA, adminId: ADMIN, text: "", createdAt: NOW })))).toMatch(/check constraint/);
    expect((await t.owner`select text from admin_notes`).map((r) => r["text"])).toEqual(["called, all fine"]);
  });
});

describe("every admin write path's statements run as settle_admin_login", () => {
  const CASE_RUN = "0192f0a0-0000-7000-8000-0000000000c1";
  let attempt: string;
  let change: string;
  let complianceCase: string;
  let check: string;

  beforeEach(async () => {
    attempt = await heldAttempt();
    change = newId();
    await t.owner`insert into contact_changes (id, user_id, attempt_id, old_contacts_sealed, new_contact_kind, new_contact_sealed, new_contact_bidx,
                    not_me_token_sha256, not_me_expires_at, hold_until, created_at)
      values (${change}, ${ADA}, ${randomUUID()}, 'sealed', 'email', 'sealed', 'bidx', ${randomUUID()}, ${NOW}, ${NOW}, ${NOW})`;
    complianceCase = newId();
    await t.owner`insert into compliance_cases (id, user_id, kind, subject_id, opened_at) values (${complianceCase}, ${ADA}, 'not_me', ${change}, ${NOW})`;
    check = newId();
    await t.owner`insert into identity_checks (id, user_id, purpose, kind, status) values (${check}, ${ADA}, 'tier3', 'document', 'pending')`;
    await t.owner`insert into rate_events (bucket, at) values (${`code:contact:email:ada@example.com`}, ${NOW})`;
    await t.owner`insert into admins (id, email, name, role, status, created_at) values
      (${ADMIN}, 'maker@settle.test', 'Maker', 'owner', 'active', ${NOW}), (${CHECKER}, 'checker@settle.test', 'Checker', 'operations', 'active', ${NOW})`;
    await t.uow.run(async (r) => {
      await r.ledger.ensureAccount(HOLDER, "holder");
      await r.ledger.ensureAccount(userAvailable(ADA), "user_available");
      await r.recon.startRun({ id: CASE_RUN, label: "REC-1210-1000", trigger: "scheduled", requestedBy: null, startedAt: NOW, staleBefore: new Date(0) });
      await r.recon.openOrUpdateCase({ kind: "wallet_shortfall", subjectKey: "w1", userId: ADA, severity: "critical", amount: 10n, ledger: 100n, chain: 90n, runId: CASE_RUN, at: NOW });
      await r.recon.openOrUpdateCase({ kind: "wallet_surplus", subjectKey: "w2", userId: ADA, severity: "warn", amount: 10n, ledger: 90n, chain: 100n, runId: CASE_RUN, at: NOW });
    });
  });

  const paths: Array<[string, (r: Repos) => Promise<unknown>]> = [
    ["insert a config_versions row", async (r) => {
      await r.config.insert("feature_flags", FLAGS, { effectiveFrom: NOW, actor: `admin:${ADMIN}`, reason: "flip", now: NOW });
    }],
    ["propose, approve, post and record an adjustment", async (r) => {
      const a = await r.adjustments.propose({ id: newId(), spec: credit, reason: "missed deposit", proposedBy: ADMIN, proposedAt: NOW });
      expect(a.serial).toMatch(/^ADJ-\d+$/);
      expect(await r.adjustments.forUpdate(a.serial)).not.toBeNull();
      expect(await r.adjustments.decide(a.id, { status: "approved", by: CHECKER, at: NOW, note: "checked" })).toBe(true);
      const { entryId } = await r.ledger.post(adjustmentEntry(credit, a.id));
      expect(await r.adjustments.setEntry(a.id, entryId)).toBe(true);
    }],
    ["reject and cancel an adjustment", async (r) => {
      const a = await r.adjustments.propose({ id: newId(), spec: credit, reason: "x", proposedBy: ADMIN, proposedAt: NOW });
      expect(await r.adjustments.decide(a.id, { status: "rejected", by: CHECKER, at: NOW, note: "no" })).toBe(true);
      const b = await r.adjustments.propose({ id: newId(), spec: credit, reason: "y", proposedBy: ADMIN, proposedAt: NOW });
      expect(await r.adjustments.decide(b.id, { status: "cancelled", by: ADMIN, at: NOW, note: "typo" })).toBe(true);
    }],
    ["escalate and resolve a recon case, with its events", async (r) => {
      const cases = await r.recon.listCases({});
      const shortfall = cases.find((c) => c.kind === "wallet_shortfall");
      const surplus = cases.find((c) => c.kind === "wallet_surplus");
      if (!shortfall || !surplus) throw new Error("the cases were not opened");
      expect(await r.recon.escalate(shortfall.serial, ADMIN, "looking", NOW)).toBe(true);
      expect(await r.recon.resolve(shortfall.serial, { by: ADMIN, note: "explained", at: NOW })).toBe(true);
      const a = await r.adjustments.propose({ id: newId(), spec: credit, reconCaseId: surplus.id, reason: "fix", proposedBy: ADMIN, proposedAt: NOW });
      expect(await r.recon.resolve(surplus.serial, { by: ADMIN, note: "adjusted", at: NOW, adjustmentId: a.id })).toBe(true);
      await r.recon.appendCaseEvent(surplus.id, { at: NOW, actor: ADMIN, event: "adjustment_proposed", detail: { serial: a.serial } });
    }],
    ["request a recon run", async (r) => {
      await r.recon.finishRun(CASE_RUN, { status: "completed", finishedAt: NOW, blockNumber: 1n, walletsChecked: 0, walletsUnchecked: 0, found: 0, opened: 0, errorCode: null, ledgerTotal: null, chainTotal: null });
      expect(await r.recon.requestRun({ id: newId(), requestedBy: ADMIN, at: NOW })).toBe(true);
    }],
    ["freeze and unfreeze a user and audit the unfreeze", async (r) => {
      expect(await r.accounts.setFrozen(ADA, null)).toBe(true);
      expect(await r.accounts.setFrozen(ADA, NOW)).toBe(true);
      expect(await r.accounts.lockCashoutProfile(ADA)).not.toBeNull();
      expect(await r.accounts.setFrozen(ADA, null)).toBe(true);
      await r.compliance.audit({ at: NOW, actor: `admin:${ADMIN}`, action: "unfreeze", subjectId: ADA, note: "n", adminId: ADMIN, category: "USR", requestId: "r", auth: "platform" });
      await r.compliance.audit({ at: NOW, actor: `admin:${ADMIN}`, action: "unfreeze:release-recovery", subjectId: attempt, note: "n", adminId: ADMIN, category: "USR" });
    }],
    ["release a held recovery", async (r) => {
      expect(await r.recovery.releaseAttempt(attempt, NOW)).toBe(true);
      await r.compliance.audit({ at: NOW, actor: `admin:${ADMIN}`, action: "recovery:release", subjectId: attempt, note: "n", adminId: ADMIN, category: "CASE" });
    }],
    ["end a held recovery", async (r) => {
      expect(await r.recovery.advanceAttempt(attempt, ["awaiting_review"], { step: "dead" })).toBe(true);
    }],
    ["confirm contacts: restore, revoke sessions, mark changes undone", async (r) => {
      expect(await r.accounts.restoreContacts(ADA, [{ kind: "email", value: "ada@example.com" }, { kind: "phone", value: "+2348000000000" }])).toEqual([]);
      await r.accounts.revokeAllSessions(ADA, NOW);
      expect(await r.recovery.markUndone(change, NOW)).toBe(true);
      await r.compliance.audit({ at: NOW, actor: `admin:${ADMIN}`, action: "contacts:confirm", subjectId: ADA, note: "kept current: n", adminId: ADMIN, category: "USR" });
    }],
    ["enqueue an outbox row (reprovision)", async (r) => {
      await r.outbox.enqueue({ topic: "wallet.provision", key: `wallet.provision:${ADA}:req`, payload: { userId: ADA } });
    }],
    ["insert an admin note", async (r) => {
      await r.admin.insertNote({ id: newId(), userId: ADA, adminId: ADMIN, text: "note", createdAt: NOW });
      expect(await r.admin.notesOf(ADA)).toHaveLength(1);
    }],
    ["close a compliance case and decide an identity check", async (r) => {
      expect(await r.compliance.closeCase(complianceCase, `admin:${ADMIN}`, "done", NOW)).toBe(true);
      expect(await r.compliance.decideCheck(check, "approved", NOW)).toBe(true);
    }],
    ["insert and update every admin table", async (r) => {
      const id = newId();
      expect(await r.admin.insertAdmin({ id, email: "New@Settle.test", name: "New", role: "support", status: "invited", invitedBy: ADMIN, createdAt: NOW })).toBe(true);
      expect(await r.admin.setRole(id, "operations")).toBe(true);
      expect(await r.admin.setStatus(id, "active")).toBe(true);
      expect(await r.admin.activeOwners()).toBe(1);
      const invite = new Uint8Array(32).fill(7);
      await r.admin.insertInvite({ tokenSha256: invite, adminId: id, expiresAt: new Date(NOW.getTime() + 60_000) });
      expect(await r.admin.useInvite(invite, NOW)).toBe(true);
      const pk = newId();
      expect(await r.admin.insertPasskey({ id: pk, adminId: id, credentialId: "cred-1", publicKey: new Uint8Array([1, 2, 3]), signCount: 0, transports: ["internal"], attachment: "platform", name: "Mac", createdAt: NOW })).toBe(true);
      await r.admin.touchPasskey(pk, 1, NOW);
      const session = newId();
      const token = new Uint8Array(32).fill(9);
      await r.admin.insertSession({ id: session, adminId: id, tokenSha256: token, passkeyId: pk, createdAt: NOW, expiresAt: new Date(NOW.getTime() + 43_200_000), sudoAt: NOW, userAgent: "test" });
      expect(await r.admin.sessionByToken(token, NOW, 1_800_000)).not.toBeNull();
      expect(await r.admin.setSudo(session, NOW)).toBe(true);
      expect(await r.admin.revokeSession(session, NOW)).toBe(true);
      expect(await r.admin.revokeSessionsOf(id, NOW)).toBe(0);
      const ch = newId();
      await r.admin.insertChallenge({ id: ch, purpose: "signin", challenge: "abc", adminId: null, expiresAt: new Date(NOW.getTime() + 60_000) });
      expect(await r.admin.takeChallenge(ch, "signin", NOW)).toEqual({ challenge: "abc", adminId: null });
      expect(await r.admin.revokePasskey(pk, NOW)).toBe(true);
    }],
  ];

  it.each(paths)("%s", async (_name, run) => {
    await probeAsAdmin(async (r) => {
      await run(r);
    });
  });

  it("unlock codes and delete from every admin table but admins (raw statements)", async () => {
    const sql = t.adminDb.$client;
    await sql
      .begin(async (q) => {
        await q`delete from rate_events where bucket = ${"code:contact:email:ada@example.com"} or bucket = ${`stepup:user:${ADA}`}`;
        for (const table of ["webauthn_challenges", "admin_invites", "admin_sessions", "admin_passkeys"]) await q.unsafe(`delete from ${table}`);
        throw new Rollback();
      })
      .catch((e: unknown) => {
        if (!(e instanceof Rollback)) throw e;
      });
  });
});
