import { createFakeKyc, createFakeScreening, FixedClock, memoryStore } from "@settle/fakes";
import { newId } from "@settle/contracts";
import { verifyTier2 } from "@settle/application";
import { createFieldCipher, createUnitOfWork } from "@settle/persistence";
import { useTestDb } from "@settle/persistence/testing";
import type { Logger, UnitOfWork } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { runCaseClose, runCases, runIdRelease, runKycDecide, runUnfreeze, type CliIo } from "./cli.js";

const t = useTestDb();
const NOW = new Date("2026-12-08T10:00:00Z");
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const BOB = "0192f0a0-0000-7000-8000-0000000000b2";
const BVN = "22345678901";
const NIN = "12345678902";
const KEY = Buffer.alloc(32, 5);
const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => quiet };
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: true, tier2Enabled: true, tier3Enabled: true, recoveryEnabled: true };

let out: string[];
let err: string[];
/** Seeds with the same PII key the CLI is given, so what the app sealed the CLI can open. */
let uow: UnitOfWork;

const io = (over: Partial<CliIo> = {}): CliIo => ({
  out: (l) => out.push(l),
  err: (l) => err.push(l),
  env: { DATABASE_URL: t.ownerUrl, SETTLE_ENV: "ci", PII_KEYS: `k1:${KEY.toString("base64")}`, PII_KEY_CURRENT: "k1" },
  now: () => NOW,
  user: "tester",
  ...over,
});

async function config(kind: string, value: unknown) {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, 1, ${t.owner.json(value as never)}, '1970-01-01', 'seed', 'test')`;
}

beforeEach(async () => {
  out = [];
  err = [];
  uow = createUnitOfWork(t.db, { cipher: createFieldCipher({ current: "k1", keys: { k1: KEY } }), log: quiet });
  await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada', 'ready', 1), (${BOB}, 'bob', 'Bob', 'ready', 2)`;
  await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA})`;
  await uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "OKAFOR ADA CHIOMA", verified: true, now: NOW }));
  await config("limit_tiers", LIMITS);
  await config("feature_flags", FLAGS);
});

const audits = () => t.owner<{ actor: string; action: string; subject_id: string; note: string | null }[]>`select actor, action, subject_id, note from ops_audit order by at, id`;
const userRow = async (id: string) => (await t.owner<{ tier: number; frozen_at: Date | null }[]>`select tier, frozen_at from users where id = ${id}`)[0];
const openCase = async (userId: string, kind: "not_me" | "document_review" | "receive_over_threshold", subjectId = newId()) => {
  const id = newId();
  await uow.run((r) => r.compliance.openCase({ id, userId, kind, subjectId, openedAt: NOW }));
  return id;
};

describe("ops cases", () => {
  it("lists every case, or only open ones, by id with no personal data", async () => {
    const open = await openCase(ADA, "receive_over_threshold", "2026-12-08");
    const closed = await openCase(BOB, "not_me");
    await uow.run((r) => r.compliance.closeCase(closed, "ops-cli:someone", "said ada@example.com", NOW));
    expect(await runCases([], io())).toBe(0);
    const all = out.join("\n");
    expect(all).toContain(open);
    expect(all).toContain(closed);
    expect(all).toContain("receive_over_threshold");
    expect(all).not.toContain("ada@example.com");
    out = [];
    expect(await runCases(["--open"], io())).toBe(0);
    expect(out.join("\n")).toContain(open);
    expect(out.join("\n")).not.toContain(closed);
  });

  it("refuses an unknown option or a missing DATABASE_URL", async () => {
    expect(await runCases(["--all"], io())).toBe(1);
    expect(await runCases([], io({ env: {} }))).toBe(1);
  });
});

describe("ops case:close", () => {
  it("closes a case and audits it", async () => {
    const id = await openCase(ADA, "receive_over_threshold", "2026-12-08");
    expect(await runCaseClose([id, "--note", "a salary, checked"], io())).toBe(0);
    expect(await t.owner`select status, closed_by, note from compliance_cases where id = ${id}`).toEqual([{ status: "closed", closed_by: "ops-cli:tester", note: "a salary, checked" }]);
    expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "case:close", subject_id: id, note: "a salary, checked" }]);
    // Again: nothing more is written.
    expect(await runCaseClose([id, "--note", "again"], io())).toBe(1);
    expect(await audits()).toHaveLength(1);
  });

  it("needs a note, and a note never carries an ID number, an account number or a contact", async () => {
    const id = await openCase(ADA, "receive_over_threshold", "2026-12-08");
    for (const argv of [[id], [id, "--note", " "], [id, "--note", `BVN ${BVN} checked`], [id, "--note", "acct 0123456789"], [id, "--note", "wrote to ada@example.com"]]) {
      expect(await runCaseClose(argv, io()), argv.join(" ")).toBe(1);
    }
    expect(err.join("\n")).not.toContain(BVN);
    expect(await audits()).toEqual([]);
  });
});

describe("ops unfreeze", () => {
  it("unfreeze clears the freeze and audits it", async () => {
    await t.owner`update users set frozen_at = ${NOW.toISOString()} where id = ${ADA}`;
    const notMe = await openCase(ADA, "not_me");
    const other = await openCase(ADA, "receive_over_threshold", "2026-12-08");
    // The app role cannot (users_money_out_guard): only the owner connection the CLI uses.
    await expect(uow.run((r) => r.accounts.setFrozen(ADA, null))).rejects.toThrow();
    expect(await runUnfreeze(["ada", "--note", "spoke to the owner on a call"], io())).toBe(0);
    expect((await userRow(ADA))?.frozen_at).toBeNull();
    expect(await t.owner`select id, status from compliance_cases where user_id = ${ADA} order by opened_at, id`).toEqual(
      expect.arrayContaining([
        { id: notMe, status: "closed" },
        { id: other, status: "open" },
      ]),
    );
    expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "unfreeze", subject_id: ADA, note: "spoke to the owner on a call" }]);
  });

  it("refuses an unknown or unfrozen user and writes nothing", async () => {
    expect(await runUnfreeze(["nobody", "--note", "x"], io())).toBe(1);
    expect(await runUnfreeze(["ada", "--note", "x"], io())).toBe(1);
    expect(await audits()).toEqual([]);
  });
});

describe("ops id:release", () => {
  it("id:release frees the number, drops the holder to tier 1 and freezes them", async () => {
    // Bob verified Ada's BVN (and his own NIN) and reached Tier 3; Ada proved it is hers.
    await uow.run(async (r) => {
      await r.compliance.claimVerifiedId("bvn", BVN, BOB, NOW);
      await r.compliance.setIdNumber(BOB, "bvn", BVN, NOW);
      await r.compliance.claimVerifiedId("nin", NIN, BOB, NOW);
      await r.compliance.setIdNumber(BOB, "nin", NIN, NOW);
      await r.compliance.setAddress(BOB, { line1: "1 Marina", city: "Lagos", state: "Lagos", country: "NG" }, NOW);
    });
    await t.owner`update users set tier = 3 where id = ${BOB}`;
    expect(await runIdRelease(["bob", "bvn", "--note", "ID_IN_USE dispute, owner proved it"], io())).toBe(0);

    expect(await t.owner`select kind, user_id from verified_ids order by kind`).toEqual([{ kind: "nin", user_id: BOB }]);
    expect(await uow.run((r) => r.compliance.kycStatus(BOB))).toEqual({ hasBvn: false, hasNin: true, hasAddress: true });
    expect(await uow.run((r) => r.compliance.idNumberMatches(BOB, "nin", NIN))).toBe("match");
    const bob = await userRow(BOB);
    expect(bob?.tier).toBe(1);
    expect(bob?.frozen_at).toEqual(NOW);
    expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "id:release:bvn", subject_id: BOB, note: "ID_IN_USE dispute, owner proved it" }]);
    expect(JSON.stringify([out, err, await audits()])).not.toContain(BVN);

    // The real owner can now claim it.
    expect(await uow.run((r) => r.compliance.claimVerifiedId("bvn", BVN, ADA, NOW))).toBe("claimed");
  });

  it("refuses a user without that verified kind, a bad kind, or an unknown user, and writes nothing", async () => {
    expect(await runIdRelease(["bob", "bvn", "--note", "x"], io())).toBe(1);
    expect(await runIdRelease(["bob", "passport", "--note", "x"], io())).toBe(1);
    expect(await runIdRelease(["nobody", "nin", "--note", "x"], io())).toBe(1);
    expect((await userRow(BOB))?.frozen_at).toBeNull();
    expect(await audits()).toEqual([]);
  });
});

describe("ops kyc:decide", () => {
  it("approve on a screen review raises the tier, closes the case and audits, through the app's settleCheck", async () => {
    const kyc = createFakeKyc({ store: memoryStore() });
    const screening = createFakeScreening({ store: memoryStore() });
    await kyc.setIdentity("bvn", BVN, { first: "Ada", middle: "Chioma", last: "Okafor" });
    await screening.flagPerson("Okafor", "review");
    expect(await verifyTier2({ uow, clock: new FixedClock(NOW), kyc, screening, log: quiet }, ADA, { kind: "bvn", number: BVN })).toEqual({ kind: "ok", value: { review: true } });
    const [check] = await t.owner<{ id: string }[]>`select id from identity_checks where user_id = ${ADA}`;
    if (!check) throw new Error("no check");

    expect(await runKycDecide([check.id, "approve", "--note", "a namesake, not the listed person"], io())).toBe(0);
    expect(out.join("\n")).toContain(`${check.id} matched`);
    expect((await userRow(ADA))?.tier).toBe(2);
    expect(await t.owner`select status, closed_by from compliance_cases where user_id = ${ADA}`).toEqual([{ status: "closed", closed_by: "ops-cli:tester" }]);
    expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "kyc:decide:approve", subject_id: check.id, note: "a namesake, not the listed person" }]);
    expect(JSON.stringify([out, err])).not.toContain(BVN);
  });

  it("refuses a bad decision, a missing note, or missing PII keys on production, and an unknown check", async () => {
    const id = newId();
    expect(await runKycDecide([id, "maybe", "--note", "x"], io())).toBe(1);
    expect(await runKycDecide([id, "approve"], io())).toBe(1);
    expect(await runKycDecide([id, "approve", "--note", "x"], io({ env: { DATABASE_URL: t.ownerUrl, SETTLE_ENV: "production" } }))).toBe(1);
    expect(err.join("\n")).toMatch(/PII_KEYS/);
    expect(await runKycDecide([id, "approve", "--note", "x"], io())).toBe(1);
    expect(err.join("\n")).toMatch(/NOT_FOUND/);
    expect(await audits()).toEqual([]);
  });

  it("never prints the connection URL on a database failure", async () => {
    const code = await runCases([], io({ env: { DATABASE_URL: "postgres://u:secretpw@127.0.0.1:1/none", SETTLE_ENV: "ci" } }));
    expect(code).toBe(1);
    expect([...out, ...err].join("\n")).not.toContain("secretpw");
  });

  it.todo("kyc:decide approve completes a pending recovery");
});
