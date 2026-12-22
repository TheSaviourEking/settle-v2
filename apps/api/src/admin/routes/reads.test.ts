import { loadAdminEnv } from "@settle/config";
import { newId, type AdminRole } from "@settle/contracts";
import { createFakePasskeys, fakePasskey, FixedClock } from "@settle/fakes";
import { createLogger } from "@settle/observability";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { useApi } from "../../testing/harness.js";
import { composeAdmin, type ComposedAdmin } from "../compose.js";

const ORIGIN = "https://admin.settle.test";
const RP_ID = "admin.settle.test";
const NOW = new Date("2026-12-10T10:00:00Z");
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const EMAIL = "ada.secret@example.com";
const PHONE = "+2348011112222";
const ACCOUNT = "0123456789";
const BVN = "22212345678";
const NIN = "12345678901";
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };

const api = useApi();
const passkeys = createFakePasskeys();
let clock: FixedClock;
let lines: string[];
let admin: ComposedAdmin;

beforeAll(async () => {
  const env = loadAdminEnv({
    NODE_ENV: "test",
    SETTLE_ENV: "ci",
    EMAIL_PROVIDER: "fake",
    DATABASE_ADMIN_URL: "postgres://unused:unused@localhost:1/unused",
    ADMIN_ORIGIN: ORIGIN,
    ADMIN_RP_ID: RP_ID,
    TRUST_PROXY: "true",
  });
  admin = await composeAdmin(env, {
    db: api.t.adminDb,
    clock: { now: () => clock.now() },
    passkeys,
    notifier: { send: async () => ({ kind: "ok", value: undefined }) },
    logger: createLogger({ service: "admin", env: "ci", sink: (l) => lines.push(l) }),
  });
});

beforeEach(async () => {
  clock = new FixedClock(NOW);
  lines = [];
  const flags = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true };
  for (const [kind, value] of [["fee_schedule", { cashoutFeeBps: 80 }], ["limit_tiers", LIMITS], ["risk_settings", RISK], ["feature_flags", flags]] as const) {
    await api.t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason) values (${kind}, 1, ${api.t.owner.json(value as never)}, '1970-01-01', 'seed', 'test')`;
  }
  await api.t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada Obi', 'ready', 2)`;
  await api.t.owner`insert into contacts (kind, value, user_id) values ('email', ${EMAIL}, ${ADA}), ('phone', ${PHONE}, ${ADA})`;
  await api.t.uow.run(async (r) => {
    await r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: ACCOUNT, accountName: "ADA OBI", verified: true, now: NOW });
    await r.compliance.setIdNumber(ADA, "bvn", BVN, NOW);
    await r.compliance.setIdNumber(ADA, "nin", NIN, NOW);
    await r.compliance.claimVerifiedId("bvn", BVN, ADA, NOW);
    await r.compliance.claimVerifiedId("nin", NIN, ADA, NOW);
  });
  await api.t.owner`insert into sessions (id, user_id, token_sha256, user_agent, created_at, expires_at) values (${newId()}, ${ADA}, 'sha-1', 'Mozilla/5.0 (iPhone)', ${NOW}, ${new Date(NOW.getTime() + 86_400_000)})`;
});

let ipN = 0;
async function seedAdmin(role: AdminRole): Promise<{ id: string; cookie: string }> {
  const id = newId();
  const cred = `cred-${role}-${id}`;
  const reg = await passkeys.verifyRegistration({ response: fakePasskey(cred), challenge: "x", origin: ORIGIN, rpId: RP_ID });
  if (reg.kind !== "ok") throw new Error("seed");
  await api.t.adminUow.run(async (r) => {
    await r.admin.insertAdmin({ id, email: `${role}-${id}@settle.test`, name: `The ${role}`, role, status: "active", invitedBy: null, createdAt: NOW });
    await r.admin.insertPasskey({ id: newId(), adminId: id, credentialId: cred, publicKey: reg.value.publicKey, signCount: 0, transports: [], attachment: "platform", name: "Laptop", createdAt: NOW });
  });
  const ip = `198.51.100.${(ipN++ % 250) + 1}`;
  const post = (path: string, json: unknown) =>
    Promise.resolve(admin.app.request(path, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, "x-settle-admin": "1", "x-forwarded-for": ip }, body: JSON.stringify(json) }));
  const o = (await (await post("/v1/auth/options", {})).json()) as { challengeId: string };
  const res = await post("/v1/auth/verify", { challengeId: o.challengeId, response: fakePasskey(cred) });
  const cookie = /__Host-settle_admin=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
  if (!cookie) throw new Error(`sign-in failed ${res.status}`);
  return { id, cookie };
}

const get = (path: string, cookie: string): Promise<Response> =>
  Promise.resolve(admin.app.request(path, { headers: { cookie: `__Host-settle_admin=${cookie}`, "x-forwarded-for": "203.0.113.9" } }));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json();

describe("admin reads", () => {
  it("the user detail never carries a full contact, account number, BVN or NIN", async () => {
    const { cookie } = await seedAdmin("support");
    const res = await get("/v1/users/ada", cookie);
    expect(res.status).toBe(200);
    const text = await res.text();
    for (const secret of [EMAIL, PHONE, ACCOUNT, BVN, NIN, "ada.secret", "8011112222"]) expect(text).not.toContain(secret);
    const v = JSON.parse(text);
    expect(v.contacts).toEqual([{ kind: "email", masked: "a···@example.com" }, { kind: "phone", masked: "···2222" }]);
    expect(v.bankAccounts).toEqual([{ id: expect.any(String), bankCode: "058", accountName: "ADA OBI", masked: "···6789", verified: true }]);
    expect(v.identity).toEqual({ tier: 2, ninVerified: true, bvnVerified: true, addressOnFile: false });
    expect(v.profile).toMatchObject({ username: "ada", name: "Ada Obi", status: "active", walletStatus: "ready" });
    expect(v.sessions).toEqual([{ device: "Mozilla/5.0 (iPhone)", startedAt: NOW.toISOString(), expiresAt: new Date(NOW.getTime() + 86_400_000).toISOString(), revoked: false }]);
    expect(v.codeLockout).toBe(false);
    expect(v.actions).toContain("pii.reveal");
    expect(v.actions).not.toContain("users.freeze");
    expect((await get("/v1/users/nobody", cookie)).status).toBe(404);
  });

  it("search by an exact email finds the user without echoing it", async () => {
    const { cookie } = await seedAdmin("support");
    for (const q of [EMAIL, "ADA.Secret@Example.com", PHONE]) {
      const res = await get(`/v1/search?q=${encodeURIComponent(q)}`, cookie);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain("secret");
      expect(text).not.toContain("example.com");
      expect(text).not.toContain("2222");
      expect(JSON.parse(text)).toEqual({ actions: [], users: [{ username: "ada", name: "Ada Obi", status: "active" }], receipts: [], payouts: [], transfers: [], deposits: [] });
    }
    // Only an exact contact: a part of one finds no one.
    expect((await json(await get(`/v1/search?q=${encodeURIComponent("ada.secret@example.co")}`, cookie))).users).toEqual([]);
    expect(lines.join("\n")).not.toContain("secret");
  });

  it("the audit log shows CLI rows as cli actors", async () => {
    const owner = await seedAdmin("owner");
    await api.t.adminUow.run(async (r) => {
      await r.compliance.audit({ at: new Date(NOW.getTime() - 2000), actor: "ops-cli:founder", action: "case:close", subjectId: "case-1", note: "Checked the documents" });
      await r.compliance.audit({ at: new Date(NOW.getTime() - 1000), actor: "system", action: "adjustment:cancel", subjectId: "ADJ-1001", note: "expired", category: "REC", target: "ADJ-1001" });
      await r.compliance.audit({
        at: NOW, actor: `admin:${owner.id}`, adminId: owner.id, category: "TEAM", action: "admin:role", subjectId: "x", target: "x", before: "Support", after: "Operations", requestId: "req-1", auth: "passkey:platform", note: "Promoted",
      });
    });
    const res = await get("/v1/audit", owner.cookie);
    expect(res.status).toBe(200);
    const items = (await json(res)).items as Array<Record<string, unknown>>;
    const byAction = Object.fromEntries(items.map((i) => [i["action"], i]));
    expect(byAction["case:close"]).toMatchObject({ who: { cli: "ops-cli:founder" }, target: "case-1", reason: "Checked the documents", requestId: null, auth: null });
    expect(byAction["adjustment:cancel"]).toMatchObject({ who: { system: true }, target: "ADJ-1001" });
    expect(byAction["admin:role"]).toMatchObject({ who: { name: "The owner", role: "owner" }, before: "Support", after: "Operations", reason: "Promoted", requestId: "req-1", auth: "passkey:platform" });
  });

  it("read-only can read everything but the audit filter by person still works", async () => {
    const ops = await seedAdmin("operations");
    const ro = await seedAdmin("read_only");
    await api.t.adminUow.run(async (r) => {
      await r.compliance.audit({ at: NOW, actor: `admin:${ops.id}`, adminId: ops.id, category: "USR", action: "user:freeze", subjectId: ADA, target: "ada", note: "Suspicious activity" });
      await r.compliance.audit({ at: NOW, actor: "ops-cli:founder", action: "case:close", subjectId: "case-1", note: "Done" });
    });
    const paths = [
      "/v1/overview", "/v1/search?q=ada", "/v1/users", "/v1/users?status=frozen", "/v1/users/ada", "/v1/journal", "/v1/journal?kind=cashout",
      "/v1/recon/runs", "/v1/recon/cases", "/v1/adjustments", "/v1/cases", "/v1/audit", "/v1/team", "/v1/passkeys", "/v1/config", "/v1/config/fee_schedule/history",
    ];
    for (const p of paths) {
      const res = await get(p, ro.cookie);
      expect(res.status, p).toBe(200);
      expect(res.headers.get("cache-control"), p).toBe("no-store");
      const body = await json(res);
      // Read-only holds no write permission: no view offers it one.
      for (const perm of body.actions ?? []) expect(["view", "audit.read", "passkeys.own"], `${p} ${perm}`).toContain(perm);
    }
    // Operations' rows only: their sign-in and the freeze, never read-only's own sign-in or the CLI's row.
    const theirs = (await json(await get(`/v1/audit?by=${ops.id}`, ro.cookie))).items as Array<{ action: string; who: { name?: string } }>;
    expect(theirs.map((i) => i.action).sort()).toEqual(["admin:signin", "user:freeze"]);
    expect(theirs.every((i) => i.who.name === "The operations")).toBe(true);
    expect((await json(await get(`/v1/audit?by=${ops.id}&category=USR`, ro.cookie))).items.map((i: { action: string }) => i.action)).toEqual(["user:freeze"]);
    expect((await json(await get("/v1/audit?by=cli", ro.cookie))).items.map((i: { action: string }) => i.action)).toEqual(["case:close"]);
    // No session: nothing.
    expect((await Promise.resolve(admin.app.request("/v1/overview"))).status).toBe(401);
    // A bad filter is a 400, not an empty page.
    expect((await get("/v1/journal?kind=everything", ro.cookie)).status).toBe(400);
    expect((await get("/v1/users?cursor=nope", ro.cookie)).status).toBe(400);
  });
});
