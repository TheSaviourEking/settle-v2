import { describe, expect, it } from "vitest";
import { ADMIN_PERMISSIONS, ADMIN_ROLES, CONFIG_EDITABLE, NEEDS_SUDO, can, type AdminPermission, type AdminRole } from "./admin.js";
import { CONFIG_SHAPES } from "./config.js";

const O = "owner", OP = "operations", S = "support", R = "read_only";
const MATRIX: Array<[AdminPermission, AdminRole[]]> = [
  ["view", [O, OP, S, R]],
  ["audit.read", [O, OP, S, R]],
  ["notes.add", [O, OP, S]],
  ["codes.unlock", [O, OP, S]],
  ["wallet.reprovision", [O, OP, S]],
  ["recon.escalate", [O, OP, S]],
  ["users.freeze", [O, OP]],
  ["recon.resolve", [O, OP]],
  ["adjustments.propose", [O, OP]],
  ["adjustments.approve", [O, OP]],
  ["config.fees", [O, OP]],
  ["config.flags", [O, OP]],
  ["config.kill", [O, OP]],
  ["team.manage", [O]],
  ["pii.reveal", [O, OP, S]],
  ["cases.decide", [O, OP]],
  ["users.unfreeze", [O, OP]],
  ["contacts.confirm", [O]],
  ["passkeys.own", [O, OP, S, R]],
];

describe("admin permissions", () => {
  it("can matches the permission matrix for every role", () => {
    expect(Object.keys(ADMIN_PERMISSIONS)).toEqual(MATRIX.map(([k]) => k));
    expect(MATRIX).toHaveLength(19);
    for (const [perm, roles] of MATRIX) {
      for (const role of ADMIN_ROLES) expect(can(role, perm), `${role} ${perm}`).toBe(roles.includes(role));
    }
  });

  it("every write permission but notes.add and recon.escalate needs sudo", () => {
    const reads: AdminPermission[] = ["view", "audit.read", "passkeys.own"];
    const expected = MATRIX.map(([k]) => k).filter((k) => !reads.includes(k) && k !== "notes.add" && k !== "recon.escalate");
    expect([...NEEDS_SUDO].sort()).toEqual([...expected].sort());
  });
});

describe("CONFIG_EDITABLE", () => {
  const FIXTURE = {
    fee_schedule: { cashoutFeeBps: 80 },
    limit_tiers: { tiers: Object.fromEntries(["1", "2", "3"].map((n) => [n, { dailyUsd: "1.00", perTxUsd: "1.00", inDailyUsd: "1.00" }])) },
    risk_settings: CONFIG_SHAPES.risk_settings.parse({
      driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00",
      sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400,
      recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20,
    }),
  } as Record<string, unknown>;

  it("every CONFIG_EDITABLE path exists in its shape", () => {
    expect(CONFIG_EDITABLE.length).toBeGreaterThan(0);
    for (const e of CONFIG_EDITABLE) {
      let v: unknown = FIXTURE[e.kind];
      for (const k of e.path) v = (v as Record<string, unknown> | undefined)?.[k];
      expect(v, `${e.kind}.${e.path.join(".")}`).toBeDefined();
    }
  });

  it("every CONFIG_EDITABLE entry names a permission, and the adjustment keys are Owner-only", () => {
    for (const e of CONFIG_EDITABLE) expect(ADMIN_PERMISSIONS, e.path.join(".")).toHaveProperty([e.perm]);
    const by = (k: string) => {
      const found = CONFIG_EDITABLE.find((e) => e.path[e.path.length - 1] === k);
      if (!found) throw new Error(`no editable row for ${k}`);
      return found;
    };
    for (const k of ["adjustmentOwnerAboveUsd", "adjustmentMaxUsd"]) {
      expect(can("operations", by(k).perm)).toBe(false);
      expect(can("owner", by(k).perm)).toBe(true);
    }
    expect(can("operations", by("cashoutFeeBps").perm)).toBe(true);
    expect(by("cashoutFeeBps").label).toBe("Cash-out fee");
    expect(by("minCashoutUsd").label).toBe("Minimum cash-out");
  });
});
