import { loadAdminEnv } from "@settle/config";
import { newId, type AdminRole } from "@settle/contracts";
import { createFakePasskeys, fakePasskey, FixedClock } from "@settle/fakes";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { useApi } from "../../testing/harness.js";
import type { ConfigRepo, UnitOfWork } from "@settle/ports";
import { createAdminApp } from "../app.js";
import { composeAdmin, type ComposedAdmin } from "../compose.js";

const ORIGIN = "https://admin.settle.test";
const RP_ID = "admin.settle.test";
const NOW = new Date("2026-12-10T10:00:00Z");
const MIN = 60_000;
const DAY = 86_400_000;

const api = useApi();
const passkeys = createFakePasskeys();
let clock: FixedClock;
let admin: ComposedAdmin;

const FEE = { cashoutFeeBps: 80 };
const TIERS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20, reconInfoBelowUsd: "1.00", reconStuckSeconds: 1800, reconPayoutFeeAllowanceUsd: "0.50", adjustmentOwnerAboveUsd: "100.00", adjustmentMaxUsd: "10000.00" };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true };

beforeAll(async () => {
  clock = new FixedClock(NOW);
  admin = await composeAdmin(
    loadAdminEnv({ NODE_ENV: "test", SETTLE_ENV: "ci", EMAIL_PROVIDER: "fake", DATABASE_ADMIN_URL: "postgres://unused:unused@localhost:1/unused", ADMIN_ORIGIN: ORIGIN, ADMIN_RP_ID: RP_ID, TRUST_PROXY: "true" }),
    { db: api.t.adminDb, clock: { now: () => clock.now() }, passkeys, notifier: { send: async () => ({ kind: "ok", value: undefined }) }, log: () => {} },
  );
});

beforeEach(async () => {
  clock = new FixedClock(NOW);
  for (const [kind, value] of [["fee_schedule", FEE], ["limit_tiers", TIERS], ["risk_settings", RISK], ["feature_flags", FLAGS]] as const) {
    await api.t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values (${kind}, 1, ${api.t.owner.json(value)}, '1970-01-01', 'seed', 'initial default')`;
  }
});

let ipN = 0;
function post(path: string, json: unknown, cookie: string, app: { request: ComposedAdmin["app"]["request"] } = admin.app): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json", origin: ORIGIN, "x-settle-admin": "1", "x-forwarded-for": `198.51.100.${(ipN++ % 250) + 1}`, cookie: `__Host-settle_admin=${cookie}` });
  return Promise.resolve(app.request(path, { method: "POST", headers, body: JSON.stringify(json) }));
}
const body = async (res: Response): Promise<Record<string, any>> => (await res.json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** An admin of `role`, signed in (sign-in opens a 5-minute sudo window). Returns the session cookie. */
async function signedIn(role: AdminRole): Promise<{ token: string; id: string }> {
  const id = newId();
  const cred = `cred-${id}`;
  const reg = await passkeys.verifyRegistration({ response: fakePasskey(cred), challenge: "x", origin: ORIGIN, rpId: RP_ID });
  if (reg.kind !== "ok") throw new Error("seed");
  await api.t.adminUow.run(async (r) => {
    await r.admin.insertAdmin({ id, email: `${role}-${id}@settle.test`, name: role, role, status: "active", invitedBy: null, createdAt: NOW });
    await r.admin.insertPasskey({ id: newId(), adminId: id, credentialId: cred, publicKey: reg.value.publicKey, signCount: 0, transports: [], attachment: "platform", name: "Laptop", createdAt: NOW });
  });
  const opts = await body(await post("/v1/auth/options", {}, ""));
  const res = await post("/v1/auth/verify", { challengeId: opts["challengeId"], response: fakePasskey(cred) }, "");
  const token = /__Host-settle_admin=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
  if (!token) throw new Error(`sign-in failed ${res.status}`);
  return { token, id };
}

const versions = async (kind: string) => (await api.t.owner<{ n: number }[]>`select count(*)::int as n from config_versions where kind = ${kind}`)[0]?.n;
const configAudits = () => api.t.owner<{ action: string; admin_id: string; request_id: string; target: string; before: string; after: string; category: string }[]>`select * from ops_audit where action like 'config:%' order by at, id`;
const flagsAt = async (at: Date) => (await api.t.adminUow.run((r) => r.config.effective("feature_flags", at)));

describe("config routes", () => {
  it("a fee change with CONFIRM writes a version and answers it", async () => {
    const { token, id } = await signedIn("operations");
    const res = await post("/v1/config/fee_schedule", { value: { cashoutFeeBps: 90 }, baseVersion: 1, effectiveFrom: "now", reason: "Fee review", confirm: "CONFIRM" }, token);
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ version: 2, before: 1, cancelledScheduled: null });
    const [row] = await configAudits();
    expect(row).toMatchObject({ action: "config:fee_schedule", admin_id: id, category: "FEE", before: "0.80%", after: "0.90%" });
    expect(row?.request_id).toBeTruthy();
  });

  it("without confirm CONFIRM a fee change is refused and nothing is written", async () => {
    const { token } = await signedIn("owner");
    for (const confirm of [undefined, "confirm", "yes"]) {
      const res = await post("/v1/config/fee_schedule", { value: { cashoutFeeBps: 90 }, baseVersion: 1, effectiveFrom: "now", reason: "Fee review", ...(confirm === undefined ? {} : { confirm }) }, token);
      expect(res.status).toBe(422);
      expect((await body(res))["error"]["code"]).toBe("CONFIG_CONFIRM_REQUIRED");
    }
    expect(await versions("fee_schedule")).toBe(1);
    expect(await configAudits()).toHaveLength(0);
  });

  it("a scheduled change takes an ISO time, and cancelling it writes the current value back", async () => {
    const { token } = await signedIn("operations");
    const at = new Date(NOW.getTime() + 2 * DAY).toISOString();
    expect((await post("/v1/config/fee_schedule", { value: { cashoutFeeBps: 120 }, baseVersion: 1, effectiveFrom: at, reason: "Planned rise", confirm: "CONFIRM" }, token)).status).toBe(200);
    const pending = await post("/v1/config/fee_schedule", { value: { cashoutFeeBps: 90 }, baseVersion: 1, effectiveFrom: "now", reason: "Fee review", confirm: "CONFIRM" }, token);
    expect(pending.status).toBe(409);
    expect((await body(pending))["error"]).toMatchObject({ code: "CONFIG_SCHEDULE_PENDING", detail: { version: "2", effectiveFrom: at } });
    const cancel = await post("/v1/config/fee_schedule/cancel-scheduled", { reason: "Rise postponed" }, token);
    expect(cancel.status).toBe(200);
    expect(await body(cancel)).toEqual({ version: 3, cancelled: { version: 2, effectiveFrom: at } });
  });

  it("GET /v1/config answers each kind's whole value, and a cancelled or killed schedule is no longer scheduled", async () => {
    const { token } = await signedIn("operations");
    const get = async () => body(await admin.app.request("/v1/config", { headers: { cookie: `__Host-settle_admin=${token}` } }));
    const first = await get();
    expect(first["kinds"]["risk_settings"]).toEqual({ version: 1, effectiveFrom: "1970-01-01T00:00:00.000Z", value: RISK, scheduled: null });
    expect(first["kinds"]["feature_flags"]["value"]).toEqual(FLAGS);
    const at = new Date(NOW.getTime() + 2 * DAY).toISOString();
    expect((await post("/v1/config/fee_schedule", { value: { cashoutFeeBps: 120 }, baseVersion: 1, effectiveFrom: at, reason: "Planned rise", confirm: "CONFIRM" }, token)).status).toBe(200);
    const scheduled = await get();
    expect(scheduled["kinds"]["fee_schedule"]["scheduled"]).toEqual({ version: 2, at, value: { cashoutFeeBps: 120 } });
    expect(scheduled["rows"].find((r: { label: string }) => r.label === "Cash-out fee")["scheduled"]).toEqual({ value: "120", at, version: 2 });
    expect((await post("/v1/config/fee_schedule/cancel-scheduled", { reason: "Rise postponed" }, token)).status).toBe(200);
    const cancelled = await get();
    expect(cancelled["kinds"]["fee_schedule"]).toMatchObject({ version: 3, value: FEE, scheduled: null });
    expect(cancelled["rows"].find((r: { label: string }) => r.label === "Cash-out fee")["scheduled"]).toBeNull();
    // A kill switch supersedes a scheduled flag change the same way.
    expect((await post("/v1/config/feature_flags", { value: { ...FLAGS, tier3Enabled: true }, baseVersion: 1, effectiveFrom: at, reason: "Tier three launch", confirm: "CONFIRM" }, token)).status).toBe(200);
    expect((await get())["kinds"]["feature_flags"]["scheduled"]).toMatchObject({ version: 2, at });
    expect((await post("/v1/flags/sendsPaused/kill", { on: true, reason: "Chain incident" }, token)).status).toBe(200);
    expect((await get())["kinds"]["feature_flags"]).toMatchObject({ version: 3, value: { ...FLAGS, sendsPaused: true }, scheduled: null });
  });

  it("operations cannot change adjustmentMaxUsd; an owner can", async () => {
    const ops = await signedIn("operations");
    const json = { value: { ...RISK, adjustmentMaxUsd: "20000.00" }, baseVersion: 1, effectiveFrom: "now", reason: "Thresholds", confirm: "CONFIRM" };
    const refused = await post("/v1/config/risk_settings", json, ops.token);
    expect(refused.status).toBe(403);
    expect((await body(refused))["error"]).toMatchObject({ code: "ADMIN_FORBIDDEN", detail: { permission: "team.manage" } });
    const owner = await signedIn("owner");
    expect((await post("/v1/config/risk_settings", json, owner.token)).status).toBe(200);
  });

  it("support cannot change config, and a lapsed sudo window is ADMIN_SUDO_REQUIRED", async () => {
    const support = await signedIn("support");
    const json = { value: { cashoutFeeBps: 90 }, baseVersion: 1, effectiveFrom: "now", reason: "Fee review", confirm: "CONFIRM" };
    const res = await post("/v1/config/fee_schedule", json, support.token);
    expect(res.status).toBe(403);
    expect((await body(res))["error"]).toMatchObject({ code: "ADMIN_FORBIDDEN", detail: { permission: "config.fees" } });
    const ops = await signedIn("operations");
    clock.advance(5 * MIN);
    expect((await body(await post("/v1/config/fee_schedule", json, ops.token)))["error"]["code"]).toBe("ADMIN_SUDO_REQUIRED");
    expect((await body(await post("/v1/flags/payoutsPaused/kill", { on: true, reason: "Outage" }, ops.token)))["error"]["code"]).toBe("ADMIN_SUDO_REQUIRED");
    expect(await versions("fee_schedule")).toBe(1);
  });

  it("an unknown kind or a bad body is VALIDATION", async () => {
    const { token } = await signedIn("owner");
    expect((await post("/v1/config/fees", { value: {}, baseVersion: 1, effectiveFrom: "now", reason: "x", confirm: "CONFIRM" }, token)).status).toBe(400);
    expect((await post("/v1/config/fee_schedule", { value: { cashoutFeeBps: 90 }, effectiveFrom: "now", reason: "x", confirm: "CONFIRM" }, token)).status).toBe(400);
    expect((await post("/v1/config/fee_schedule", { value: { cashoutFeeBps: 90 }, baseVersion: 1, effectiveFrom: "soon", reason: "x", confirm: "CONFIRM" }, token)).status).toBe(400);
  });

  it("the kill switch writes one version changing only that key, without CONFIRM", async () => {
    const { token, id } = await signedIn("operations");
    const res = await post("/v1/flags/sendsPaused/kill", { on: true, reason: "Chain incident" }, token);
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ version: 2, cancelledScheduled: null });
    expect(await versions("feature_flags")).toBe(2);
    expect((await flagsAt(NOW)).value).toEqual({ ...FLAGS, sendsPaused: true });
    expect(await configAudits()).toEqual([expect.objectContaining({ action: "config:feature_flags", admin_id: id, category: "FLG", target: "sendsPaused", before: "Off", after: "On" })]);
    // And off again.
    expect(await body(await post("/v1/flags/sendsPaused/kill", { on: false, reason: "Incident over" }, token))).toEqual({ version: 3, cancelledScheduled: null });
    expect((await flagsAt(NOW)).value).toEqual(FLAGS);
  });

  it("a kill switch set while a flag change is scheduled writes now, cancels the scheduled version and says so", async () => {
    const { token } = await signedIn("operations");
    const at = new Date(NOW.getTime() + DAY).toISOString();
    expect((await post("/v1/config/feature_flags", { value: { ...FLAGS, tier3Enabled: true }, baseVersion: 1, effectiveFrom: at, reason: "Tier three launch", confirm: "CONFIRM" }, token)).status).toBe(200);
    const res = await post("/v1/flags/payoutsPaused/kill", { on: true, reason: "Provider outage" }, token);
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ version: 3, cancelledScheduled: { version: 2, effectiveFrom: at } });
    expect(await flagsAt(new Date(at))).toEqual({ version: 3, value: { ...FLAGS, payoutsPaused: true } });
    const kill = (await configAudits()).filter((a) => a.target === "payoutsPaused");
    expect(kill).toHaveLength(1);
    expect(kill[0]?.after).toBe("On; cancelled scheduled v2 for 2026-12-11 11:00 WAT");
  });

  it("only payoutsPaused and sendsPaused are kill switches, and support cannot use them", async () => {
    const { token } = await signedIn("owner");
    const res = await post("/v1/flags/tier3Enabled/kill", { on: true, reason: "Nope" }, token);
    expect(res.status).toBe(400);
    expect((await body(res))["error"]["code"]).toBe("VALIDATION");
    const support = await signedIn("support");
    const refused = await post("/v1/flags/payoutsPaused/kill", { on: true, reason: "Outage" }, support.token);
    expect((await body(refused))["error"]).toMatchObject({ code: "ADMIN_FORBIDDEN", detail: { permission: "config.kill" } });
    expect(await versions("feature_flags")).toBe(1);
  });

  it("pressing a kill switch already in that state, with nothing scheduled, answers the current version", async () => {
    const { token } = await signedIn("operations");
    const res = await post("/v1/flags/payoutsPaused/kill", { on: false, reason: "Outage over" }, token);
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ version: 1, cancelledScheduled: null });
    expect(await versions("feature_flags")).toBe(1);
    expect(await configAudits()).toHaveLength(0);
  });

  it("the generic flags change refuses the kill switches", async () => {
    const { token } = await signedIn("owner");
    for (const key of ["payoutsPaused", "sendsPaused"]) {
      const res = await post("/v1/config/feature_flags", { value: { ...FLAGS, [key]: true }, baseVersion: 1, effectiveFrom: "now", reason: "Pause", confirm: "CONFIRM" }, token);
      expect(res.status).toBe(400);
      expect((await body(res))["error"]["code"]).toBe("VALIDATION");
    }
    // Other flags still change there.
    expect((await post("/v1/config/feature_flags", { value: { ...FLAGS, tier3Enabled: true }, baseVersion: 1, effectiveFrom: "now", reason: "Tier three", confirm: "CONFIRM" }, token)).status).toBe(200);
    expect(await versions("feature_flags")).toBe(2);
  });

  /**
   * The admin app over a unit of work that, the first `times` times a kill takes the flags lock, first commits another
   * flags version from elsewhere (toggling withdrawalsEnabled): the kill's base has moved by the time it checks.
   */
  function racedApp(times: number) {
    let n = 0;
    const uow: UnitOfWork = {
      run: (fn) =>
        admin.services.uow.run((r) => {
          const lockKind: ConfigRepo["lockKind"] = async (kind) => {
            if (kind === "feature_flags" && n < times) {
              n++;
              await api.t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
                select 'feature_flags', max(version) + 1, jsonb_set(
                  (select value from config_versions where kind = 'feature_flags' order by version desc limit 1),
                  '{withdrawalsEnabled}', to_jsonb(${n % 2 === 1})), now() - interval '1 year', 'other', 'elsewhere'
                from config_versions where kind = 'feature_flags'`;
            }
            return r.config.lockKind(kind);
          };
          return fn({ ...r, config: { ...r.config, lockKind } });
        }),
    };
    return createAdminApp({ ...admin.services, uow });
  }

  it("a kill switch that races another flag change reads again and sets only its key on top", async () => {
    const { token } = await signedIn("operations");
    const res = await post("/v1/flags/payoutsPaused/kill", { on: true, reason: "Provider outage" }, token, racedApp(1));
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ version: 3, cancelledScheduled: null });
    // The other change (v2) is kept, with the kill on top of it.
    expect(await flagsAt(NOW)).toEqual({ version: 3, value: { ...FLAGS, withdrawalsEnabled: true, payoutsPaused: true } });
  });

  it("a kill switch that keeps racing gives up after three tries with CONFLICT", async () => {
    const { token } = await signedIn("operations");
    const res = await post("/v1/flags/payoutsPaused/kill", { on: true, reason: "Provider outage" }, token, racedApp(3));
    expect(res.status).toBe(409);
    expect((await body(res))["error"]["code"]).toBe("CONFLICT");
    // Only the three racing versions were written; the kill wrote nothing.
    expect(await versions("feature_flags")).toBe(4);
    expect((await flagsAt(NOW)).value.payoutsPaused).toBe(false);
  });
});
