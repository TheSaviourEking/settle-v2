import { proposeAdjustment } from "@settle/application";
import { newId, usd, type AdminRole } from "@settle/contracts";
import { fakePasskey } from "@settle/fakes";
import { holder, userAvailable } from "@settle/domain";
import { describe, expect, it } from "vitest";
import { CONSOLE_NOW as NOW, useConsole } from "../../testing/console.js";

const k = useConsole();
const { api } = k;
const DAY = 86_400_000;
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const HOLDER = holder("fake", "acct-ada", "USDC");

type Me = { id: string; token: string };
type Call = { method: "POST" | "PATCH" | "DELETE"; path: string; json: unknown };
type Row = { action: string; category: string | null; admin_id: string | null; request_id: string | null; actor: string; auth: string | null };

/** Ada, frozen or not, her wallet `pending` (so it can be provisioned again), her ledger accounts. */
async function seedAda(o: { frozen?: boolean } = {}): Promise<void> {
  await api.t.owner`insert into users (id, username, display_name, wallet_status, tier, frozen_at) values (${ADA}, 'ada', 'Ada Obi', 'pending', 2, ${o.frozen ? NOW : null})`;
  await api.t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA})`;
  await api.t.uow.run(async (r) => {
    await r.ledger.ensureAccount(userAvailable(ADA), "user_available");
    await r.ledger.ensureAccount(HOLDER, "holder");
  });
}

async function openReconCase(): Promise<string> {
  const runId = newId();
  return api.t.uow.run(async (r) => {
    await r.recon.startRun({ id: runId, label: "REC-1210-1000", trigger: "scheduled", requestedBy: null, startedAt: NOW, staleBefore: new Date(NOW.getTime() - DAY) });
    const c = await r.recon.openOrUpdateCase({ kind: "wallet_shortfall", subjectKey: HOLDER, userId: ADA, severity: "warn", amount: 5_000_000n, ledger: 5_000_000n, chain: 0n, runId, at: NOW });
    await r.recon.finishRun(runId, { status: "completed", finishedAt: NOW, blockNumber: 1n, walletsChecked: 1, walletsUnchecked: 0, found: 1, opened: 1, errorCode: null, ledgerTotal: null, chainTotal: null });
    return c.serial;
  });
}

/** A proposal of $1 to Ada, by `by` (an operations admin): its serial. */
async function proposed(by: string): Promise<string> {
  const a = { adminId: by, role: "operations" as const, name: "x", sessionId: "s", requestId: "setup", auth: "passkey:platform", sudoUntil: new Date(k.clock.now().getTime() + 300_000) };
  const p = await proposeAdjustment({ uow: api.t.adminUow, clock: k.clock }, a, { spec: { template: "credit_user", userId: ADA, holderKey: HOLDER, amount: usd(1_000_000n) }, reason: "Missed deposit" });
  if (p.kind !== "ok") throw new Error("propose");
  return p.value.serial;
}

/** A recovery of Ada held at awaiting_review (sealed through the api's uow, whose keys the admin app shares). */
async function heldRecovery(): Promise<string> {
  const id = newId();
  await api.composed.services.uow.run(async (r) => {
    await r.recovery.insertAttempt({ id, tokenSha256: id.replace(/-/g, "").padEnd(64, "0"), expiresAt: new Date(NOW.getTime() + 1_800_000), createdAt: NOW });
    await r.recovery.advanceAttempt(id, "bank", { userId: ADA, step: "awaiting_review", identityPassedAt: NOW, newContact: { kind: "phone", value: "+2348055555555" } });
  });
  return id;
}

/** "It wasn't me" pressed an hour ago on a change of Ada's: her recoveries are held after it. */
async function pressedAnHourAgo(): Promise<void> {
  const change = newId();
  const at = new Date(NOW.getTime() - 3_600_000);
  await api.composed.services.uow.run(async (r) => {
    await r.recovery.insertContactChange({
      id: change, userId: ADA, attemptId: newId(), oldContacts: [{ kind: "email", value: "ada@example.com" }], newContact: { kind: "email", value: "thief@new.example" },
      notMeTokenSha256: `nm-${change}`, notMeExpiresAt: new Date(at.getTime() + 30 * DAY), holdUntil: new Date(at.getTime() - 1), createdAt: new Date(at.getTime() - 60_000),
    });
    await r.recovery.markUndone(change, at);
  });
}

async function openComplianceCase(kind: "receive_over_threshold" | "document_review"): Promise<{ caseId: string; checkId: string }> {
  const caseId = newId();
  const checkId = newId();
  await api.t.uow.run(async (r) => {
    if (kind === "document_review") {
      await r.compliance.insertCheck({ id: checkId, userId: ADA, purpose: "tier3", kind: "document", number: null, providerRef: `doc_${checkId}:review`, status: "review", createdAt: NOW, decidedAt: null, pairCheckId: null, confirmVerdict: null });
    }
    await r.compliance.openCase({ id: caseId, userId: ADA, kind, subjectId: kind === "document_review" ? checkId : "2026-12-10", openedAt: NOW });
  });
  return { caseId, checkId };
}

/** Every write route: who calls it, what it needs, and the audit rows (action, category) it writes, in order. */
const ROUTES: Array<{ name: string; role: AdminRole; setup: (me: Me) => Promise<Call>; rows: Array<[string, string]> }> = [
  { name: "freeze", role: "operations", setup: async () => (await seedAda(), { method: "POST", path: "/v1/users/ada/freeze", json: { reason: "Suspicious logins" } }), rows: [["freeze", "USR"]] },
  {
    name: "unfreeze, releasing two held recoveries",
    role: "operations",
    setup: async () => {
      await seedAda({ frozen: true });
      const release = [await heldRecovery(), await heldRecovery()];
      return { method: "POST", path: "/v1/users/ada/unfreeze", json: { reason: "Called the owner", release } };
    },
    rows: [["unfreeze", "USR"], ["unfreeze:release-recovery", "USR"], ["unfreeze:release-recovery", "USR"]],
  },
  {
    name: "confirm contacts",
    role: "owner",
    setup: async () => (await seedAda({ frozen: true }), { method: "POST", path: "/v1/users/ada/confirm-contacts", json: { keep: "current", reason: "Called the owner" } }),
    rows: [["contacts:confirm", "USR"], ["unfreeze", "USR"]],
  },
  { name: "unlock codes", role: "support", setup: async () => (await seedAda(), { method: "POST", path: "/v1/users/ada/unlock-codes", json: { reason: "Locked out" } }), rows: [["codes:unlock", "USR"]] },
  { name: "reprovision", role: "support", setup: async () => (await seedAda(), { method: "POST", path: "/v1/users/ada/reprovision", json: { reason: "Wallet stuck" } }), rows: [["wallet:reprovision", "USR"]] },
  { name: "add a note", role: "support", setup: async () => (await seedAda(), { method: "POST", path: "/v1/users/ada/notes", json: { text: "Asked about a payout" } }), rows: [["note:add", "USR"]] },
  { name: "reveal", role: "support", setup: async () => (await seedAda(), { method: "POST", path: "/v1/users/ada/reveal", json: { field: "email", reason: "On a call" } }), rows: [["pii:reveal:email", "PII"]] },
  { name: "run now", role: "operations", setup: async () => ({ method: "POST", path: "/v1/recon/run", json: { reason: "After an outage" } }), rows: [["recon:run", "REC"]] },
  {
    name: "resolve a discrepancy",
    role: "operations",
    setup: async () => (await seedAda(), { method: "POST", path: `/v1/recon/cases/${await openReconCase()}/resolve`, json: { reason: "Explained" } }),
    rows: [["recon:resolve", "REC"]],
  },
  {
    name: "escalate a discrepancy",
    role: "support",
    setup: async () => (await seedAda(), { method: "POST", path: `/v1/recon/cases/${await openReconCase()}/escalate`, json: { reason: "Needs the founder" } }),
    rows: [["recon:escalate", "REC"]],
  },
  {
    name: "propose an adjustment",
    role: "operations",
    setup: async () => (await seedAda(), { method: "POST", path: "/v1/adjustments", json: { spec: { template: "credit_user", username: "ada", holderKey: HOLDER, amount: "1000000" }, reason: "Missed deposit" } }),
    rows: [["adjustment:propose", "REC"]],
  },
  {
    name: "approve an adjustment",
    role: "owner",
    setup: async () => (await seedAda(), { method: "POST", path: `/v1/adjustments/${await proposed((await k.signedIn("operations")).id)}/approve`, json: { reason: "Checked" } }),
    rows: [["adjustment:approve", "REC"]],
  },
  {
    name: "reject an adjustment",
    role: "owner",
    setup: async () => (await seedAda(), { method: "POST", path: `/v1/adjustments/${await proposed((await k.signedIn("operations")).id)}/reject`, json: { reason: "No such deposit" } }),
    rows: [["adjustment:reject", "REC"]],
  },
  {
    name: "cancel your adjustment",
    role: "operations",
    setup: async (me) => (await seedAda(), { method: "POST", path: `/v1/adjustments/${await proposed(me.id)}/cancel`, json: { reason: "Wrong amount" } }),
    rows: [["adjustment:cancel", "REC"]],
  },
  {
    name: "close a case",
    role: "operations",
    setup: async () => (await seedAda(), { method: "POST", path: `/v1/cases/${(await openComplianceCase("receive_over_threshold")).caseId}/close`, json: { reason: "Salary" } }),
    rows: [["case:close", "CASE"]],
  },
  {
    name: "decide a case",
    role: "operations",
    setup: async () => {
      await seedAda();
      const c = await openComplianceCase("document_review");
      return { method: "POST", path: `/v1/cases/${c.caseId}/decide`, json: { checkId: c.checkId, decision: "reject", reason: "Blurry" } };
    },
    rows: [["kyc:decide:reject", "CASE"]],
  },
  {
    name: "release a held recovery",
    role: "operations",
    setup: async () => {
      await seedAda();
      await pressedAnHourAgo();
      return { method: "POST", path: `/v1/recoveries/${await heldRecovery()}/release`, json: { reason: "Called the old contact" } };
    },
    rows: [["recovery:release", "CASE"]],
  },
  { name: "invite", role: "owner", setup: async () => ({ method: "POST", path: "/v1/team/invites", json: { email: "nkem@settle.test", name: "Nkem", role: "support", reason: "New hire" } }), rows: [["admin:invite", "TEAM"]] },
  {
    name: "change a role",
    role: "owner",
    setup: async () => ({ method: "PATCH", path: `/v1/team/${(await k.signedIn("support")).id}`, json: { role: "operations", reason: "Promoted" } }),
    rows: [["admin:role", "TEAM"]],
  },
  {
    name: "disable an admin",
    role: "owner",
    setup: async () => ({ method: "POST", path: `/v1/team/${(await k.signedIn("support")).id}/disable`, json: { reason: "Left" } }),
    rows: [["admin:disable", "TEAM"]],
  },
  {
    name: "add a passkey",
    role: "read_only",
    setup: async (me) => {
      const o = (await (await k.call("POST", "/v1/passkeys/options", me.token, {})).json()) as { challengeId: string };
      return { method: "POST", path: "/v1/passkeys/verify", json: { challengeId: o.challengeId, response: fakePasskey(`cred-2-${me.id}`) } };
    },
    rows: [["admin:passkey:add", "TEAM"]],
  },
  {
    name: "revoke a passkey",
    role: "read_only",
    setup: async (me) => {
      const id = newId();
      await api.t.adminUow.run((r) => r.admin.insertPasskey({ id, adminId: me.id, credentialId: `cred-2-${me.id}`, publicKey: new Uint8Array([1]), signCount: 0, transports: [], attachment: "platform", name: "Phone", createdAt: NOW }));
      return { method: "DELETE", path: `/v1/passkeys/${id}`, json: { reason: "Lost it" } };
    },
    rows: [["admin:passkey:revoke", "TEAM"]],
  },
];

/** Refused writes: each writes no audit row. */
const REFUSED: Array<{ name: string; role: AdminRole; setup: () => Promise<Call>; code: string; lapse?: true }> = [
  { name: "freeze a frozen user", role: "operations", setup: async () => (await seedAda({ frozen: true }), { method: "POST", path: "/v1/users/ada/freeze", json: { reason: "Again" } }), code: "CONFLICT" },
  { name: "unfreeze a user who is not frozen", role: "operations", setup: async () => (await seedAda(), { method: "POST", path: "/v1/users/ada/unfreeze", json: { reason: "x" } }), code: "NOT_FROZEN" },
  { name: "reveal a BVN", role: "support", setup: async () => (await seedAda(), { method: "POST", path: "/v1/users/ada/reveal", json: { field: "bvn", reason: "x" } }), code: "VALIDATION" },
  { name: "a write without a reason", role: "operations", setup: async () => (await seedAda(), { method: "POST", path: "/v1/users/ada/freeze", json: {} }), code: "ADMIN_REASON_REQUIRED" },
  { name: "read-only writing", role: "read_only", setup: async () => (await seedAda(), { method: "POST", path: "/v1/users/ada/unlock-codes", json: { reason: "x" } }), code: "ADMIN_FORBIDDEN" },
  { name: "a write past the sudo window", role: "operations", lapse: true, setup: async () => (await seedAda(), { method: "POST", path: "/v1/users/ada/freeze", json: { reason: "Suspicious" } }), code: "ADMIN_SUDO_REQUIRED" },
  {
    name: "decide with a check that is not the case's",
    role: "operations",
    setup: async () => {
      await seedAda();
      const c = await openComplianceCase("document_review");
      return { method: "POST", path: `/v1/cases/${c.caseId}/decide`, json: { checkId: newId(), decision: "reject", reason: "Blurry" } };
    },
    code: "VALIDATION",
  },
  {
    name: "revoke another admin's passkey",
    role: "owner",
    setup: async () => {
      const other = await k.signedIn("support");
      const [pk] = await api.t.owner<{ id: string }[]>`select id from admin_passkeys where admin_id = ${other.id}`;
      return { method: "DELETE", path: `/v1/passkeys/${pk?.id ?? ""}`, json: { reason: "Not theirs" } };
    },
    code: "NOT_FOUND",
  },
  { name: "invite an active admin", role: "owner", setup: async () => ({ method: "POST", path: "/v1/team/invites", json: { email: "nkem@settle.test", name: "Nkem", role: "support", reason: "Again" } }), code: "ADMIN_FORBIDDEN" },
];

const auditIds = async () => new Set((await api.t.owner<{ id: string }[]>`select id from ops_audit`).map((r) => r.id));
async function newRows(before: Set<string>): Promise<Row[]> {
  const all = await api.t.owner<(Row & { id: string })[]>`select id, action, category, admin_id, request_id, actor, auth from ops_audit order by at, id`;
  return all.filter((r) => !before.has(r.id)).map((r) => ({ action: r.action, category: r.category, admin_id: r.admin_id, request_id: r.request_id, actor: r.actor, auth: r.auth }));
}

describe("console writes and the audit log", () => {
  it.each(ROUTES)("every write route writes exactly the audit rows in the table, each with admin_id and request_id: $name", async ({ role, setup, rows }) => {
    const me = await k.signedIn(role);
    const call = await setup(me);
    const before = await auditIds();
    const res = await k.call(call.method, call.path, me.token, call.json);
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
    const written = await newRows(before);
    expect(written.map((r) => [r.action, r.category])).toEqual(rows);
    for (const r of written) {
      // `auth` too, on the rows settleCheck and the recovery module write: how the session signed in.
      expect(r).toMatchObject({ admin_id: me.id, actor: `admin:${me.id}`, auth: "passkey:platform" });
      expect(r.request_id).toEqual(expect.any(String));
    }
    // One request, one request id.
    expect(new Set(written.map((r) => r.request_id)).size).toBe(1);
  });

  it("starting to add a passkey writes no audit row", async () => {
    const me = await k.signedIn("read_only");
    const before = await auditIds();
    const res = await k.call("POST", "/v1/passkeys/options", me.token, {});
    expect(res.status).toBe(200);
    expect(await newRows(before)).toEqual([]);
  });

  it.each(REFUSED)("a refused write writes no audit row: $name", async ({ role, setup, code, lapse }) => {
    if (role === "owner") await api.t.adminUow.run((r) => r.admin.insertAdmin({ id: newId(), email: "nkem@settle.test", name: "Nkem", role: "support", status: "active", invitedBy: null, createdAt: NOW }));
    const me = await k.signedIn(role);
    const call = await setup();
    if (lapse) k.clock.advance(6 * 60_000);
    const before = await auditIds();
    const res = await k.call(call.method, call.path, me.token, call.json);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(code);
    expect(await newRows(before)).toEqual([]);
  });
});
