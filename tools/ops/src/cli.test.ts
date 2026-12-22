import { createFakeKyc, createFakeScreening, FixedClock, memoryStore } from "@settle/fakes";
import { newId } from "@settle/contracts";
import { completeAwaitingRecoveries, completeRecovery, notMe, notMeToken, recoveryBankBuckets, recoveryIdentity, verifyTier2, type RecoveryDeps } from "@settle/application";
import { createFieldCipher, createUnitOfWork, recoveryBankKey } from "@settle/persistence";
import { useTestDb } from "@settle/persistence/testing";
import type { Logger, UnitOfWork } from "@settle/ports";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { main, runAdminInvite, runCaseClose, runCases, runIdRelease, runKycDecide, runRecoveryHeld, runRecoveryRelease, runRecoveryResetBank, runUnfreeze, runConfirmContacts, type CliIo } from "./cli.js";

const t = useTestDb();
const NOW = new Date("2026-12-08T10:00:00Z");
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const BOB = "0192f0a0-0000-7000-8000-0000000000b2";
const BVN = "22345678901";
const NIN = "12345678902";
const KEY = Buffer.alloc(32, 5);
const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => quiet };
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: true, tier2Enabled: true, tier3Enabled: true, recoveryEnabled: true, tier2RequiresBvn: true };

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
  await config("risk_settings", RISK);
});

/** What a mutating command names before it runs: host and database, never the credentials. */
const target = (): string => {
  const u = new URL(t.ownerUrl);
  return `${u.host}${u.pathname}`;
};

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
  it("refuses a not_me case: ops unfreeze closes it", async () => {
    const id = await openCase(ADA, "not_me");
    expect(await runCaseClose([id, "--note", "tidying up"], io())).toBe(1);
    expect(err.join("\n")).toContain(`case ${id} is a not_me case: ops unfreeze closes it; nothing was changed`);
    expect(await t.owner`select status from compliance_cases where id = ${id}`).toEqual([{ status: "open" }]);
    expect(await audits()).toEqual([]);
  });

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

  it("a note may name things by id, but never a spaced ID number, a date of birth or a phone number", async () => {
    const id = await openCase(ADA, "receive_over_threshold", "2026-12-08");
    const checkId = "0192f0a0-0000-7000-8000-0000000000a1"; // a UUID: its zero run is not a number
    for (const note of ["BVN 223 4567 8901 checked", "BVN 223-4567-8901", "BVN 223.4567.8901", "born 1990-03-12", "dob 12/03/1990", "born 12 March 1990", "called +2348031234567", "called + 234 803", "called 0803 123 4567", "222  333  444  55", "222 - 333 - 444 - 55", "222_333_444_55", "222 / 333 / 444 / 55"]) {
      expect(await runCaseClose([id, "--note", note], io()), note).toBe(1);
    }
    expect(await audits()).toEqual([]);
    expect(await runCaseClose([id, "--note", `check ${checkId} was a namesake`], io())).toBe(0);
    expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "case:close", subject_id: id, note: `check ${checkId} was a namesake` }]);
  });

  it("checkNote returns required, too_long and pii codes, and the CLI still prints its old texts", async () => {
    const id = await openCase(ADA, "receive_over_threshold", "2026-12-08");
    const cases: Array<[string[], string]> = [
      [[], "error: --note is required: why"],
      [["--note", "  "], "error: --note is required: why"],
      [["--note", "x".repeat(501)], "error: --note is at most 500 characters"],
      [["--note", "called +2348031234567"], "error: --note must not carry an ID, account or phone number: name things by id"],
      [["--note", "born 12 March 1990"], "error: --note must not carry a date (it could be a date of birth): name things by id"],
      [["--note", "wrote to ada@example.com"], "error: --note must not carry an email address: name things by id"],
    ];
    for (const [extra, line] of cases) {
      err = [];
      expect(await runCaseClose([id, ...extra], io()), line).toBe(1);
      expect(err).toEqual([line, "usage: pnpm ops:case:close <caseId> --note <text>"]);
    }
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
    // Without --yes: the target is named and nothing changes.
    expect(await runUnfreeze(["ada", "--note", "spoke to the owner on a call"], io())).toBe(1);
    expect(err.join("\n")).toMatch(/--yes/);
    expect((await userRow(ADA))?.frozen_at).toEqual(NOW);
    out = [];
    expect(await runUnfreeze(["ada", "--note", "spoke to the owner on a call", "--yes"], io())).toBe(0);
    expect(out[0]).toBe(`database: ${target()}`);
    expect((await userRow(ADA))?.frozen_at).toBeNull();
    expect(await t.owner`select id, status from compliance_cases where user_id = ${ADA} order by opened_at, id`).toEqual(
      expect.arrayContaining([
        { id: notMe, status: "closed" },
        { id: other, status: "open" },
      ]),
    );
    expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "unfreeze", subject_id: ADA, note: "spoke to the owner on a call" }]);
  });

  describe("held recoveries", () => {
    const SECRET = "not-me-token-secret-0123456789abcdef";
    const NEW_PHONE = "+2348099999999";
    /** A frozen Ada with a recovery held at awaiting_review: identity proved, new contact verified. */
    async function frozenWithHeld(doc = false): Promise<string> {
      await t.owner`update users set frozen_at = ${NOW.toISOString()} where id = ${ADA}`;
      const attemptId = newId();
      const checkId = doc ? newId() : null;
      await uow.run(async (r) => {
        const [account] = await r.accounts.listBankAccountsPublic(ADA);
        if (checkId) {
          await r.compliance.insertCheck({ id: checkId, userId: ADA, purpose: "recovery", kind: "document", number: null, providerRef: `doc_${checkId}`, status: "approved", createdAt: NOW, decidedAt: NOW, pairCheckId: null, confirmVerdict: null });
        }
        await r.recovery.insertAttempt({ id: attemptId, tokenSha256: attemptId.replace(/-/g, "").padEnd(64, "0"), expiresAt: new Date(NOW.getTime() + 1_800_000), createdAt: NOW });
        await r.recovery.advanceAttempt(attemptId, "bank", { userId: ADA, bankAccountId: account?.id ?? null, step: "awaiting_review", identityPassedAt: NOW, documentCheckId: checkId, newContact: { kind: "phone", value: NEW_PHONE } });
      });
      return attemptId;
    }
    /** What a press of "It wasn't me" leaves: a contact change undone at NOW (the account is frozen by `frozenWithHeld`). */
    async function pressed(): Promise<void> {
      const id = newId();
      await uow.run(async (r) => {
        await r.recovery.insertContactChange({
          id, userId: ADA, attemptId: newId(), oldContacts: [{ kind: "email", value: "ada@example.com" }], newContact: { kind: "email", value: "thief@new.example" },
          notMeTokenSha256: `nm-${id}`, notMeExpiresAt: new Date(NOW.getTime() + 2_592_000_000), holdUntil: new Date(NOW.getTime() - 1), createdAt: new Date(NOW.getTime() - 3_600_000),
        });
        await r.recovery.markUndone(id, NOW);
      });
    }
    const stepOf = async (id: string) => (await t.owner<{ step: string }[]>`select step from recovery_attempts where id = ${id}`)[0]?.step;
    const sweep = () =>
      completeAwaitingRecoveries({ uow, clock: new FixedClock(NOW), log: quiet, completeRecovery: (id) => completeRecovery({ uow, clock: new FixedClock(NOW), log: quiet, notMeTokenSecret: SECRET }, id) });

    it("before asking for --yes it lists the held recoveries, and changes nothing", async () => {
      const ident = await frozenWithHeld();
      const doc = await frozenWithHeld(true);
      expect(await runUnfreeze(["ada", "--note", "spoke to the owner on a call"], io())).toBe(1);
      const text = out.join("\n");
      expect(text).toContain(`held recovery ${ident} since ${NOW.toISOString()} via identity`);
      expect(text).toContain(`held recovery ${doc} since ${NOW.toISOString()} via document`);
      expect(text).toMatch(/--release-recovery <attemptId>/);
      expect(err.join("\n")).toMatch(/--yes/);
      expect([await stepOf(ident), await stepOf(doc)]).toEqual(["awaiting_review", "awaiting_review"]);
      expect((await userRow(ADA))?.frozen_at).toEqual(NOW);
      expect([...out, ...err].join("\n")).not.toContain(NEW_PHONE);
    });

    it("after an unfreeze the held attempt is dead, and the sweep completes nothing", async () => {
      const held = await frozenWithHeld();
      expect(await runUnfreeze(["ada", "--note", "spoke to the owner on a call", "--yes"], io())).toBe(0);
      expect(out).toContain(`user ${ADA} unfrozen; 0 not_me case(s) closed; 0 held recovery(ies) released for the sweep, 1 ended`);
      expect((await userRow(ADA))?.frozen_at).toBeNull();
      expect(await stepOf(held)).toBe("dead");
      expect(await sweep()).toBe(true);
      expect(await stepOf(held)).toBe("dead");
      expect(await t.owner`select 1 from contact_changes`).toEqual([]);
      expect(await t.owner`select value from contacts where user_id = ${ADA}`).toEqual([{ value: "ada@example.com" }]);
    });

    it("with --release-recovery the named held attempt is left, and the sweep completes it", async () => {
      const held = await frozenWithHeld();
      expect(await runUnfreeze(["ada", "--note", "the owner asked for it on a call", "--release-recovery", held, "--yes"], io())).toBe(0);
      expect(out).toContain(`user ${ADA} unfrozen; 0 not_me case(s) closed; 1 held recovery(ies) released for the sweep, 0 ended`);
      expect(await audits()).toEqual([
        { actor: "ops-cli:tester", action: "unfreeze", subject_id: ADA, note: "the owner asked for it on a call" },
        { actor: "ops-cli:tester", action: "unfreeze:release-recovery", subject_id: held, note: "the owner asked for it on a call" },
      ]);
      expect(await stepOf(held)).toBe("awaiting_review");
      expect(await sweep()).toBe(true);
      expect(await stepOf(held)).toBe("done");
      expect(await t.owner`select kind, value from contacts where user_id = ${ADA} order by kind`).toEqual([
        { kind: "email", value: "ada@example.com" },
        { kind: "phone", value: NEW_PHONE },
      ]);
    });

    it("after a press, --release-recovery marks the held attempt released, and the sweep completes it despite the 30-day hold", async () => {
      await pressed();
      const held = await frozenWithHeld();
      expect(await runUnfreeze(["ada", "--note", "the owner started this recovery", "--release-recovery", held, "--yes"], io())).toBe(0);
      const [row] = await t.owner<{ released_at: Date | null }[]>`select released_at from recovery_attempts where id = ${held}`;
      expect(row?.released_at).toEqual(NOW);
      expect(await sweep()).toBe(true);
      expect(await stepOf(held)).toBe("done");
      // The app role can never release an attempt itself.
      await expect(t.db.$client`update recovery_attempts set released_at = now() where id = ${held}`).rejects.toThrow(/permission denied/);
    });

    it("two held attempts, release one: the other ends", async () => {
      const mine = await frozenWithHeld();
      const other = await frozenWithHeld(true);
      expect(await runUnfreeze(["ada", "--note", "the owner started the identity one", "--release-recovery", mine, "--yes"], io())).toBe(0);
      expect(out).toContain(`user ${ADA} unfrozen; 0 not_me case(s) closed; 1 held recovery(ies) released for the sweep, 1 ended`);
      expect([await stepOf(mine), await stepOf(other)]).toEqual(["awaiting_review", "dead"]);
      const released = await t.owner<{ id: string; released_at: Date | null }[]>`select id, released_at from recovery_attempts`;
      expect(released.find((r) => r.id === mine)?.released_at).toEqual(NOW);
      expect(released.find((r) => r.id === other)?.released_at).toBeNull();
      expect(await sweep()).toBe(true);
      expect([await stepOf(mine), await stepOf(other)]).toEqual(["done", "dead"]);
    });

    it("a --release-recovery naming an attempt already released is skipped with a line, not an error", async () => {
      const held = await frozenWithHeld();
      const before = new Date(NOW.getTime() - 60_000);
      await t.owner`update recovery_attempts set released_at = ${before.toISOString()} where id = ${held}`;
      expect(await runUnfreeze(["ada", "--note", "the owner started it", "--release-recovery", held, "--yes"], io())).toBe(0);
      expect(out).toContain(`held recovery ${held} was already released: left for the sweep as it was`);
      expect(out).toContain(`user ${ADA} unfrozen; 0 not_me case(s) closed; 0 held recovery(ies) released for the sweep, 0 ended`);
      expect(await stepOf(held)).toBe("awaiting_review");
      expect((await t.owner<{ released_at: Date }[]>`select released_at from recovery_attempts where id = ${held}`)[0]?.released_at).toEqual(before);
      expect((await audits()).map((a) => a.action)).toEqual(["unfreeze"]);
    });

    it("a --release-recovery id that is not a held attempt of this user is refused, and nothing changes", async () => {
      const held = await frozenWithHeld();
      // Bob's own held attempt, an unknown id and a malformed one.
      await t.owner`update users set frozen_at = ${NOW.toISOString()} where id = ${BOB}`;
      const bobs = newId();
      await uow.run(async (r) => {
        await r.recovery.insertAttempt({ id: bobs, tokenSha256: bobs.replace(/-/g, "").padEnd(64, "0"), expiresAt: new Date(NOW.getTime() + 1_800_000), createdAt: NOW });
        await r.recovery.advanceAttempt(bobs, "bank", { userId: BOB, step: "awaiting_review", identityPassedAt: NOW, newContact: { kind: "phone", value: NEW_PHONE } });
      });
      for (const id of [bobs, newId()]) {
        err = [];
        expect(await runUnfreeze(["ada", "--note", "the owner started it", "--release-recovery", id, "--yes"], io()), id).toBe(1);
        expect(err.join("\n")).toContain(`${id} is not a held recovery of user ${ADA}`);
      }
      expect(await runUnfreeze(["ada", "--note", "x", "--release-recovery", "not-an-id", "--yes"], io())).toBe(1);
      expect((await userRow(ADA))?.frozen_at).toEqual(NOW);
      expect([await stepOf(held), await stepOf(bobs)]).toEqual(["awaiting_review", "awaiting_review"]);
      expect(await t.owner`select 1 from recovery_attempts where released_at is not null`).toEqual([]);
      expect(await audits()).toEqual([]);
    });

    it("after a press, an attempt held without a release stays held once unfrozen by other means", async () => {
      await pressed();
      const held = await frozenWithHeld();
      await t.owner`update users set frozen_at = null where id = ${ADA}`;
      expect(await sweep()).toBe(true);
      expect(await stepOf(held)).toBe("awaiting_review");
      expect(await t.owner`select 1 from contact_changes where undone_at is null`).toEqual([]);
    });
  });

  describe("the clean-account chain check", () => {
    const SECRET = "not-me-token-secret-0123456789abcdef";
    const DAY = 86_400_000;
    const OWNER = [{ kind: "email", value: "ada@example.com" }, { kind: "phone", value: "+2348011112222" }];
    const contacts = () => t.owner<{ kind: string; value: string }[]>`select kind, value from contacts where user_id = ${ADA} order by kind`;
    beforeEach(async () => {
      await t.owner`insert into contacts (kind, value, user_id) values ('phone', '+2348011112222', ${ADA})`;
    });
    /**
     * What a completed recovery leaves, as `completeRecovery` writes it: the snapshot is every contact the account
     * has now (so it carries any contact an earlier attacker change installed), and `contact` replaces its kind.
     */
    async function recovered(daysAgo: number, contact: { kind: "email" | "phone"; value: string }): Promise<string> {
      const id = newId();
      const at = new Date(NOW.getTime() - daysAgo * DAY);
      const snapshot = (await contacts()).map((c) => ({ kind: c.kind as "email" | "phone", value: c.value }));
      await uow.run((r) =>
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
      expect(await notMe({ uow, clock, log: quiet }, { token: notMeToken(SECRET, changeId) })).toMatchObject({ kind: "ok", value: { frozen: true } });
    }
    /** Closes Ada's open cases as a hand edit would (status, closed_by, closed_at), outside ops case:close. */
    const closeAllCases = async (by: string) => {
      const open = await t.owner<{ id: string }[]>`select id from compliance_cases where user_id = ${ADA} and status = 'open'`;
      for (const { id } of open) await uow.run((r) => r.compliance.closeCase(id, by, "by hand", NOW));
    };
    const T_EMAIL = { kind: "email" as const, value: "thief@new.example" };
    const T_PHONE = { kind: "phone" as const, value: "+2348099999999" };

    it("pressed newest first: the dry run shows the chain, a clean verdict and the earliest snapshot to call, audits that read once, and --yes unfreezes a clean account", async () => {
      const t1 = await recovered(5, T_EMAIL);
      const t2 = await recovered(3, T_PHONE);
      await press(t2, 2);
      await press(t1, 1);
      expect(await runUnfreeze(["ada", "--note", "before calling the owner"], io())).toBe(1);
      const text = out.join("\n");
      expect(text).toContain(`change ${t1} made ${new Date(NOW.getTime() - 5 * DAY).toISOString()} undone ${new Date(NOW.getTime() - DAY).toISOString()} new email t···@new.example link used`);
      expect(text).toContain(`change ${t2} made ${new Date(NOW.getTime() - 3 * DAY).toISOString()} undone ${new Date(NOW.getTime() - 2 * DAY).toISOString()} new phone ···9999 link used`);
      expect(text).toContain("verdict: clean");
      expect(text).toContain("call the contacts of the earliest change's snapshot: email a···@example.com, phone ···2222");
      expect([...out, ...err].join("\n")).not.toMatch(/ada@example\.com|2348011112222|thief@|2348099999999/);
      expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "unfreeze:read-contacts", subject_id: ADA, note: "before calling the owner" }]);
      expect(await runUnfreeze(["ada", "--note", "called the owner", "--yes"], io())).toBe(0);
      expect((await userRow(ADA))?.frozen_at).toBeNull();
      expect(await contacts()).toEqual(OWNER);
    });

    it("N1: only the newer change pressed, the older one still live: refused (a) until the owner presses the older link", async () => {
      const t1 = await recovered(5, T_EMAIL);
      const t2 = await recovered(3, T_PHONE);
      await press(t2, 2);
      // The press restored T2's snapshot, which carries T1's attacker email.
      expect(await contacts()).toEqual([T_EMAIL, OWNER[1]]);
      expect(await runUnfreeze(["ada", "--note", "before calling the owner"], io())).toBe(1);
      expect(out.join("\n")).toContain(`change ${t1} made ${new Date(NOW.getTime() - 5 * DAY).toISOString()} live new email t···@new.example link works`);
      expect(out.join("\n")).toContain("verdict: refused (a): 1 change(s) still live (listed above); the owner presses these links, newest first, then run this again");
      // The contacts to call are T1's snapshot, the owner's: never the attacker email the account carries now.
      expect(out.join("\n")).toContain("call the contacts of the earliest change's snapshot: email a···@example.com, phone ···2222");
      err = [];
      expect(await runUnfreeze(["ada", "--note", "called the owner", "--yes"], io())).toBe(1);
      expect(err.join("\n")).toContain(`change ${t1} made ${new Date(NOW.getTime() - 5 * DAY).toISOString()} new email t···@new.example link works`);
      expect(err.join("\n")).toContain("the owner presses these links, newest first, then run this again; nothing was changed");
      expect((await userRow(ADA))?.frozen_at).not.toBeNull();
      // The dry run's read and the refused --yes's read (m4): each opened sealed contacts, so each is audited.
      expect(await audits()).toEqual([
        { actor: "ops-cli:tester", action: "unfreeze:read-contacts", subject_id: ADA, note: "before calling the owner" },
        { actor: "ops-cli:tester", action: "unfreeze:read-contacts", subject_id: ADA, note: "called the owner" },
      ]);
      // The remedy: the owner presses T1's link (now the latest live change), which restores T1's own snapshot.
      await press(t1, 1);
      expect(await contacts()).toEqual(OWNER);
      expect(await runUnfreeze(["ada", "--note", "called the owner", "--yes"], io())).toBe(0);
    });

    it("N1 with the older link expired: refused (a), and the remedy is the founder", async () => {
      await recovered(40, T_EMAIL);
      const t2 = await recovered(15, T_PHONE);
      await press(t2, 2);
      expect(await runUnfreeze(["ada", "--note", "called the owner", "--yes"], io())).toBe(1);
      expect(err.join("\n")).toMatch(/link expired/);
      expect(err.join("\n")).toContain("escalate to the founder; nothing was changed");
      expect(err.join("\n")).not.toMatch(/presses these links/);
    });

    it("N2: the older change pressed first, then the newer: refused (b), and the refusal stays after the newer press", async () => {
      const t1 = await recovered(5, T_EMAIL);
      const t2 = await recovered(3, T_PHONE);
      await press(t1, 2); // T2 was live: T1's press restored nothing
      expect(await runUnfreeze(["ada", "--note", "before calling the owner"], io())).toBe(1);
      expect(out.join("\n")).toContain("verdict: refused (b): a link was pressed out of order");
      expect(await runUnfreeze(["ada", "--note", "called the owner", "--yes"], io())).toBe(1);
      expect(err.join("\n")).toContain("a link was pressed out of order; the contacts may still include one a recovery installed; escalate to the founder; nothing was changed");
      await press(t2, 1); // restores T2's snapshot, the attacker email included
      expect(await contacts()).toEqual([T_EMAIL, OWNER[1]]);
      err = [];
      expect(await runUnfreeze(["ada", "--note", "called the owner", "--yes"], io())).toBe(1);
      expect(err.join("\n")).toContain("a link was pressed out of order");
      expect(err.join("\n")).not.toMatch(/presses these links/);
      expect((await userRow(ADA))?.frozen_at).not.toBeNull();
      // Only the reads (the dry run and each refused --yes): the refusals changed nothing else.
      expect((await audits()).map((a) => a.action)).toEqual(["unfreeze:read-contacts", "unfreeze:read-contacts", "unfreeze:read-contacts"]);
    });

    it("N3 variant 1: the owner reclaims 45 days late and the attacker presses the reclaim's link: refused (a) by provenance, founder", async () => {
      const t1 = await recovered(50, T_EMAIL); // the attacker; its link expired 20 days ago
      const t2 = await recovered(5, { kind: "email", value: "ada@example.com" }); // the owner, back late
      expect(await contacts()).toEqual(OWNER);
      await press(t2, 4); // the attacker: T2's notice reached their email too
      expect(await contacts()).toEqual([T_EMAIL, OWNER[1]]);
      expect(await runUnfreeze(["ada", "--note", "before calling the owner"], io())).toBe(1);
      const text = out.join("\n");
      expect(text).toContain(`change ${t1} made ${new Date(NOW.getTime() - 50 * DAY).toISOString()} live new email t···@new.example link expired`);
      expect(text).toContain("verdict: refused (a): 1 change(s) still live (listed above); escalate to the founder");
      // The contacts to call are T1's snapshot, from before the attacker: never the attacker email.
      expect(text).toContain("call the contacts of the earliest change's snapshot: email a···@example.com, phone ···2222");
      err = [];
      expect(await runUnfreeze(["ada", "--note", "called the owner", "--yes"], io())).toBe(1);
      expect(err.join("\n")).toContain(`change ${t1} `);
      expect(err.join("\n")).toContain("escalate to the founder; nothing was changed");
      expect((await userRow(ADA))?.frozen_at).not.toBeNull();
    });

    it("N3 variant 3: notMeTokenTtlSeconds lowered to 1 h after the changes: each change keeps its own window, so N1 is still refused", async () => {
      const t1 = await recovered(5, T_EMAIL);
      const t2 = await recovered(3, T_PHONE);
      await press(t2, 2);
      await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
        values ('risk_settings', 2, ${t.owner.json({ ...RISK, notMeTokenTtlSeconds: 3600 } as never)}, ${new Date(NOW.getTime() - 3_600_000).toISOString()}, 'seed', 'test')`;
      expect(await runUnfreeze(["ada", "--note", "called the owner", "--yes"], io())).toBe(1);
      expect(err.join("\n")).toContain(`change ${t1} made ${new Date(NOW.getTime() - 5 * DAY).toISOString()} new email t···@new.example link works`);
      expect((await userRow(ADA))?.frozen_at).not.toBeNull();
    });

    it("the owner's own old recovery whose contact is still on the account blocks too (provenance); its link expired, so the founder decides", async () => {
      const own = await recovered(60, { kind: "phone", value: "+2348077777777" }); // two months ago, never pressed
      const t2 = await recovered(3, T_EMAIL);
      await press(t2, 2);
      expect(await runUnfreeze(["ada", "--note", "called the owner", "--yes"], io())).toBe(1);
      expect(err.join("\n")).toContain(`change ${own} made ${new Date(NOW.getTime() - 60 * DAY).toISOString()} new phone ···7777 link expired`);
      expect(err.join("\n")).toContain("escalate to the founder; nothing was changed");
    });

    it("N4: a not_me case closed by hand does not switch the gate off: a press since the last unfreeze still seeds the chain", async () => {
      await recovered(5, T_EMAIL);
      const t2 = await recovered(3, T_PHONE);
      await press(t2, 2);
      await closeAllCases("ops-psql:someone");
      expect(await runUnfreeze(["ada", "--note", "called the owner", "--yes"], io())).toBe(1);
      expect(err.join("\n")).toMatch(/the account still carries a contact a recovery installed/);
      expect((await userRow(ADA))?.frozen_at).not.toBeNull();
    });

    it("presses settled before the last unfreeze do not seed: an incident the founder resolved does not block a later freeze", async () => {
      const t1 = await recovered(20, T_EMAIL);
      const t2 = await recovered(18, T_PHONE);
      await press(t1, 17); // out of order: T2 was live
      await press(t2, 16);
      // The founder repaired the account by hand, closed the cases and recorded the unfreeze.
      await t.owner`update contacts set value = 'ada@example.com' where user_id = ${ADA} and kind = 'email'`;
      await t.owner`update contacts set value = '+2348011112222' where user_id = ${ADA} and kind = 'phone'`;
      await closeAllCases("ops-psql:founder");
      await t.owner`insert into ops_audit (id, at, actor, action, subject_id, note)
        values (${newId()}, ${new Date(NOW.getTime() - 15 * DAY).toISOString()}, 'ops-psql:founder', 'unfreeze', ${ADA}, 'repaired by hand')`;
      // Frozen again later for another reason (an ID dispute): nothing pressed since.
      await t.owner`update users set frozen_at = ${NOW.toISOString()} where id = ${ADA}`;
      expect(await runUnfreeze(["ada", "--note", "the ID dispute is settled", "--yes"], io())).toBe(0);
      expect(t1).not.toBe(t2);
    });

    it("the attacker presses the newer change's link themselves (it reached their email): refused (a), and the contacts to call are the owner's", async () => {
      const t1 = await recovered(5, T_EMAIL);
      const t2 = await recovered(3, T_PHONE);
      await press(t2, 1); // the case's snapshot holds the attacker's own email
      expect(await runUnfreeze(["ada", "--note", "before calling the owner"], io())).toBe(1);
      expect(out.join("\n")).toContain("call the contacts of the earliest change's snapshot: email a···@example.com, phone ···2222");
      err = [];
      expect(await runUnfreeze(["ada", "--note", "called the owner", "--yes"], io())).toBe(1);
      expect(err.join("\n")).toContain(`change ${t1} `);
      expect(err.join("\n")).not.toContain(`change ${t2} `);
      expect((await userRow(ADA))?.frozen_at).not.toBeNull();
    });

    describe("ops confirm-contacts", () => {
      it("ops:confirm-contacts without --yes prints masked snapshots and audits the read", async () => {
        const t1 = await recovered(5, T_EMAIL);
        const t2 = await recovered(3, T_PHONE);
        await press(t2, 2);
        expect(await runConfirmContacts(["ada", "--snapshot", t1, "--note", "before calling the owner"], io())).toBe(1);
        const text = out.join("\n");
        // The dry run's account of the chain, as ops:unfreeze prints it.
        expect(text).toContain(`change ${t1} made ${new Date(NOW.getTime() - 5 * DAY).toISOString()} live new email t···@new.example link works`);
        expect(text).toContain("verdict: refused (a): 1 change(s) still live (listed above)");
        expect(text).toContain("current contacts: email t···@new.example, phone ···2222");
        expect(text).toContain(`snapshot of change ${t1} made ${new Date(NOW.getTime() - 5 * DAY).toISOString()}: email a···@example.com, phone ···2222`);
        expect(text).toContain(`snapshot of change ${t2} made ${new Date(NOW.getTime() - 3 * DAY).toISOString()}: email t···@new.example, phone ···2222`);
        expect(text).toContain("confirm-contacts is the founder's: run it only after calling the owner on the snapshot you keep");
        expect(text).not.toContain("is not in the chain");
        expect(err.join("\n")).toMatch(/--yes/);
        expect([...out, ...err].join("\n")).not.toMatch(/ada@example\.com|2348011112222|thief@|2348099999999/);
        expect(await audits()).toEqual([
          { actor: "ops-cli:tester", action: "unfreeze:read-contacts", subject_id: ADA, note: "before calling the owner" },
          { actor: "ops-cli:tester", action: "contacts:read", subject_id: ADA, note: "before calling the owner" },
        ]);
        expect((await userRow(ADA))?.frozen_at).not.toBeNull();
        expect(await contacts()).toEqual([T_EMAIL, OWNER[1]]);
      });

      it("ops:confirm-contacts without --yes says when the snapshot named is not in the chain", async () => {
        const t1 = await recovered(5, T_EMAIL);
        await t.owner`update users set frozen_at = ${NOW.toISOString()} where id = ${ADA}`;
        await openCase(ADA, "not_me", t1);
        const other = newId();
        expect(await runConfirmContacts(["ada", "--snapshot", other, "--note", "before calling the owner"], io())).toBe(1);
        expect(out).toContain(`change ${other} is not in the chain; --yes would refuse`);
        expect(out.join("\n")).toContain(`snapshot of change ${t1} made `);
        expect((await userRow(ADA))?.frozen_at).not.toBeNull();
      });

      it("ops:confirm-contacts --yes restores the snapshot kept and unfreezes", async () => {
        const t1 = await recovered(5, T_EMAIL);
        const t2 = await recovered(3, T_PHONE);
        await press(t2, 2);
        expect(await runConfirmContacts(["ada", "--snapshot", t1, "--note", "called the owner", "--yes"], io())).toBe(0);
        expect(out).toEqual([`database: ${target()}`, `user ${ADA}: contacts confirmed (snapshot ${t1}); 0 session(s) revoked, 1 change(s) undone, 0 held recovery(ies) ended; unfrozen`]);
        expect(await contacts()).toEqual(OWNER);
        expect((await userRow(ADA))?.frozen_at).toBeNull();
        expect((await audits()).map((a) => a.action)).toEqual(["contacts:confirm", "unfreeze"]);
        out = [];
        await t.owner`update users set frozen_at = ${NOW.toISOString()} where id = ${ADA}`;
        expect(await runConfirmContacts(["ada", "--current", "--note", "called the owner", "--yes"], io())).toBe(0);
        expect(out).toContain(`user ${ADA}: contacts confirmed (current); 0 session(s) revoked, 0 change(s) undone, 0 held recovery(ies) ended; unfrozen`);
      });

      it("ops:confirm-contacts refuses a not frozen user, a change outside the chain and a taken contact, changing nothing", async () => {
        const t1 = await recovered(5, T_EMAIL);
        expect(await runConfirmContacts(["ada", "--current", "--note", "called the owner", "--yes"], io())).toBe(1);
        expect(err).toContain(`error: user ${ADA} is not frozen; nothing was changed`);
        await t.owner`update users set frozen_at = ${NOW.toISOString()} where id = ${ADA}`;
        await openCase(ADA, "not_me", t1);
        const other = newId();
        err = [];
        expect(await runConfirmContacts(["ada", "--snapshot", other, "--note", "called the owner", "--yes"], io())).toBe(1);
        expect(err).toContain(`error: change ${other} is not in the chain of user ${ADA}; nothing was changed`);
        await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${BOB})`;
        err = [];
        expect(await runConfirmContacts(["ada", "--snapshot", t1, "--note", "called the owner", "--yes"], io())).toBe(1);
        expect(err).toContain(`error: a contact in the snapshot of change ${t1} belongs to another user now; nothing was changed`);
        expect([...out, ...err].join("\n")).not.toMatch(/ada@example\.com|2348011112222|thief@/);
        expect((await userRow(ADA))?.frozen_at).not.toBeNull();
        expect(await contacts()).toEqual([T_EMAIL, OWNER[1]]);
      });

      it("ops:confirm-contacts refuses a note with a phone number", async () => {
        const t1 = await recovered(5, T_EMAIL);
        await t.owner`update users set frozen_at = ${NOW.toISOString()} where id = ${ADA}`;
        expect(await runConfirmContacts(["ada", "--snapshot", t1, "--note", "called +2348031234567", "--yes"], io())).toBe(1);
        expect(err[0]).toBe("error: --note must not carry an ID, account or phone number: name things by id");
        expect(err.join("\n")).not.toContain("2348031234567");
        expect(await audits()).toEqual([]);
        expect((await userRow(ADA))?.frozen_at).not.toBeNull();
      });

      it("ops:confirm-contacts takes exactly one of --snapshot and --current", async () => {
        const t1 = await recovered(5, T_EMAIL);
        for (const argv of [["ada", "--note", "x", "--yes"], ["ada", "--snapshot", t1, "--current", "--note", "x", "--yes"], ["ada", "--snapshot", "not-an-id", "--note", "x", "--yes"]]) {
          err = [];
          expect(await runConfirmContacts(argv, io()), argv.join(" ")).toBe(1);
          expect(err.join("\n")).toContain("usage: pnpm ops:confirm-contacts <username> (--snapshot <changeId> | --current) --note <text> [--yes]");
        }
        expect(await audits()).toEqual([]);
      });
    });
  });

  it("refuses an unknown or unfrozen user and writes nothing", async () => {
    expect(await runUnfreeze(["nobody", "--note", "x", "--yes"], io())).toBe(1);
    expect(await runUnfreeze(["ada", "--note", "x", "--yes"], io())).toBe(1);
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
    expect(await runIdRelease(["bob", "--kind", "bvn", "--note", "ID_IN_USE dispute, owner proved it"], io())).toBe(1);
    expect(err.join("\n")).toMatch(/--yes/);
    expect(out).toEqual([`database: ${target()}`]);
    expect(await t.owner`select kind from verified_ids order by kind`).toEqual([{ kind: "bvn" }, { kind: "nin" }]);
    out = [];
    err = [];
    expect(await runIdRelease(["bob", "--kind", "bvn", "--note", "ID_IN_USE dispute, owner proved it", "--yes"], io())).toBe(0);

    expect(await t.owner`select kind, user_id from verified_ids order by kind`).toEqual([{ kind: "nin", user_id: BOB }]);
    expect(await uow.run((r) => r.compliance.kycStatus(BOB))).toEqual({ hasBvn: false, hasNin: true, hasAddress: true });
    expect(await uow.run((r) => r.compliance.idNumberMatches(BOB, "nin", NIN))).toBe("match");
    const bob = await userRow(BOB);
    expect(bob?.tier).toBe(1);
    expect(bob?.frozen_at).toEqual(NOW);
    expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "id:release:bvn", subject_id: BOB, note: "ID_IN_USE dispute, owner proved it" }]);
    expect(JSON.stringify([out, err, await audits()])).not.toContain(BVN);

    // What else the row held survives, still sealed under the same key.
    expect((await uow.run((r) => r.compliance.getKyc(BOB)))?.address).toEqual({ line1: "1 Marina", city: "Lagos", state: "Lagos", country: "NG" });

    // The real owner can now claim it.
    expect(await uow.run((r) => r.compliance.claimVerifiedId("bvn", BVN, ADA, NOW))).toBe("claimed");
  });

  it("id:release of the only thing the row held leaves no users_kyc row", async () => {
    await uow.run(async (r) => {
      await r.compliance.claimVerifiedId("bvn", BVN, BOB, NOW);
      await r.compliance.setIdNumber(BOB, "bvn", BVN, NOW);
    });
    expect(await runIdRelease(["bob", "--kind", "bvn", "--note", "ID_IN_USE dispute", "--yes"], io())).toBe(0);
    expect(await t.owner`select 1 from users_kyc where user_id = ${BOB}`).toEqual([]);
    expect(await uow.run((r) => r.compliance.kycStatus(BOB))).toEqual({ hasBvn: false, hasNin: false, hasAddress: false });
    expect(await t.owner`select 1 from verified_ids`).toEqual([]);
  });

  it("id:release of the NIN keeps the BVN matching", async () => {
    await uow.run(async (r) => {
      await r.compliance.claimVerifiedId("bvn", BVN, BOB, NOW);
      await r.compliance.setIdNumber(BOB, "bvn", BVN, NOW);
      await r.compliance.claimVerifiedId("nin", NIN, BOB, NOW);
      await r.compliance.setIdNumber(BOB, "nin", NIN, NOW);
    });
    expect(await runIdRelease(["bob", "--kind", "nin", "--note", "ID_IN_USE dispute", "--yes"], io())).toBe(0);
    expect(await uow.run((r) => r.compliance.idNumberMatches(BOB, "bvn", BVN))).toBe("match");
    expect(await uow.run((r) => r.compliance.kycStatus(BOB))).toEqual({ hasBvn: true, hasNin: false, hasAddress: false });
    expect(await t.owner`select kind, user_id from verified_ids`).toEqual([{ kind: "bvn", user_id: BOB }]);
    expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "id:release:nin", subject_id: BOB, note: "ID_IN_USE dispute" }]);
  });

  it("id:release with no kind frees both NIN and BVN", async () => {
    await uow.run(async (r) => {
      for (const [kind, number] of [["nin", NIN], ["bvn", BVN]] as const) {
        await r.compliance.claimVerifiedId(kind, number, BOB, NOW);
        await r.compliance.setIdNumber(BOB, kind, number, NOW);
      }
      await r.compliance.setAddress(BOB, { line1: "1 Marina", city: "Lagos", state: "Lagos", country: "NG" }, NOW);
    });
    await t.owner`update users set tier = 3 where id = ${BOB}`;
    expect(await runIdRelease(["bob", "--note", "ID_IN_USE dispute, a stolen pair", "--yes"], io())).toBe(0);
    expect(await t.owner`select 1 from verified_ids`).toEqual([]);
    expect(await uow.run((r) => r.compliance.kycStatus(BOB))).toEqual({ hasBvn: false, hasNin: false, hasAddress: true });
    expect((await uow.run((r) => r.compliance.getKyc(BOB)))?.address).toEqual({ line1: "1 Marina", city: "Lagos", state: "Lagos", country: "NG" });
    const bob = await userRow(BOB);
    expect(bob?.tier).toBe(1);
    expect(bob?.frozen_at).toEqual(NOW);
    expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "id:release:nin+bvn", subject_id: BOB, note: "ID_IN_USE dispute, a stolen pair" }]);
    expect(JSON.stringify([out, err, await audits()])).not.toMatch(new RegExp(`${NIN}|${BVN}`));
    // Both numbers can now be claimed by their owner.
    expect(await uow.run((r) => r.compliance.claimVerifiedId("nin", NIN, ADA, NOW))).toBe("claimed");
    expect(await uow.run((r) => r.compliance.claimVerifiedId("bvn", BVN, ADA, NOW))).toBe("claimed");
  });

  it("id:release with no kind frees the one ID a user holds", async () => {
    await uow.run(async (r) => {
      await r.compliance.claimVerifiedId("bvn", BVN, BOB, NOW);
      await r.compliance.setIdNumber(BOB, "bvn", BVN, NOW);
    });
    expect(await runIdRelease(["bob", "--note", "ID_IN_USE dispute", "--yes"], io())).toBe(0);
    expect(await t.owner`select 1 from verified_ids`).toEqual([]);
    expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "id:release:bvn", subject_id: BOB, note: "ID_IN_USE dispute" }]);
  });

  it("id:release takes no positional kind", async () => {
    await uow.run(async (r) => {
      await r.compliance.claimVerifiedId("bvn", BVN, BOB, NOW);
      await r.compliance.setIdNumber(BOB, "bvn", BVN, NOW);
    });
    expect(await runIdRelease(["bob", "bvn", "--note", "x", "--yes"], io())).toBe(1);
    expect(err).toContain("usage: pnpm ops:id:release <username> [--kind bvn|nin] --note <text> --yes");
    expect(await t.owner`select kind from verified_ids`).toEqual([{ kind: "bvn" }]);
    expect((await userRow(BOB))?.frozen_at).toBeNull();
    expect(await audits()).toEqual([]);
  });

  it("refuses a user without that verified kind, a bad kind, or an unknown user, and writes nothing", async () => {
    expect(await runIdRelease(["bob", "--kind", "bvn", "--note", "x", "--yes"], io())).toBe(1);
    expect(await runIdRelease(["bob", "--note", "x", "--yes"], io())).toBe(1);
    expect(await runIdRelease(["bob", "--kind", "passport", "--note", "x", "--yes"], io())).toBe(1);
    expect(await runIdRelease(["nobody", "--kind", "nin", "--note", "x", "--yes"], io())).toBe(1);
    expect((await userRow(BOB))?.frozen_at).toBeNull();
    expect(await audits()).toEqual([]);
  });
});

describe("ops kyc:decide", () => {
  it("approve on a screen review raises the tier, closes the case and audits, through the app's settleCheck", async () => {
    const kyc = createFakeKyc({ store: memoryStore() });
    const screening = createFakeScreening({ store: memoryStore() });
    // One person behind both IDs (the same name and the fake's default date of birth), with a flagged surname.
    await kyc.setIdentity("nin", NIN, { first: "Ada", middle: "Chioma", last: "Okafor" });
    await kyc.setIdentity("bvn", BVN, { first: "Ada", middle: "Chioma", last: "Okafor" });
    await screening.flagPerson("Okafor", "review");
    expect(await verifyTier2({ uow, clock: new FixedClock(NOW), kyc, screening, log: quiet }, ADA, { nin: NIN, bvn: BVN })).toEqual({ kind: "ok", value: { review: true } });
    const [check] = await t.owner<{ id: string }[]>`select id from identity_checks where user_id = ${ADA} and kind = 'nin'`;
    if (!check) throw new Error("no check");

    expect(await runKycDecide([check.id, "approve", "--note", "a namesake, not the listed person"], io())).toBe(0);
    expect(out).toEqual([`database: ${target()}`, `pair ${check.id}: BVN match; open cases: person_screen`, `check ${check.id} matched`]);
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

  it("never prints the connection URL or its password on a database failure, even a malformed one", async () => {
    const id = newId();
    for (const url of ["postgres://u:secretpw@127.0.0.1:1/none", "postgres://u:secretpw@h:5x/d", "postgres://u:secretpw@[bad/d", "not a url secretpw"]) {
      const env = { ...io().env, DATABASE_URL: url };
      expect(await runCases([], io({ env })), url).toBe(1);
      expect(await runCaseClose([id, "--note", "x"], io({ env })), url).toBe(1);
      expect(await runUnfreeze(["ada", "--note", "x", "--yes"], io({ env })), url).toBe(1);
      expect(await runIdRelease(["bob", "--kind", "bvn", "--note", "x", "--yes"], io({ env })), url).toBe(1);
      expect(await runKycDecide([id, "approve", "--note", "x"], io({ env })), url).toBe(1);
      expect(await runRecoveryHeld([], io({ env })), url).toBe(1);
      expect(await runRecoveryRelease([id, "--note", "x", "--yes"], io({ env })), url).toBe(1);
      expect(await runRecoveryResetBank(["058", "0123456789", "--note", "x", "--yes"], io({ env })), url).toBe(1);
    }
    expect(err.length).toBeGreaterThan(0);
    expect([...out, ...err].join("\n")).not.toContain("secretpw");
  });

  it("the target line never carries the user or any part of the password, however odd the URL", async () => {
    const U = "(unparseable URL)";
    // [DATABASE_URL, the target shown, the credentials in it (user and password, wherever they sit)]
    const table: Array<[string, string, string[]]> = [
      // Rounds 1 and 2.
      ["postgres://u:secretpw@127.0.0.1:1/none", "127.0.0.1:1/none", ["u", "secretpw"]],
      ["postgres://u:secretpw@h:5x/d", U, ["u", "secretpw"]],
      ["postgres://u:secretpw@[bad/d", U, ["u", "secretpw"]],
      ["not a url secretpw", U, ["secretpw"]],
      ["postgres://u:sec?retpw@h/d", U, ["u", "sec?retpw"]],
      ["postgres://u:sec#retpw@h:5432/d", U, ["u", "sec#retpw"]],
      ["postgres://u:p@ss@h/d", U, ["u", "p@ss"]],
      ["postgres://h/d?password=se@cret", U, ["se@cret"]],
      // Round 3: no path, and a password in the options.
      ["postgres://h?password=se@cret", U, ["se@cret"]],
      ["postgres://u@h:5432?password=sec@retpw", U, ["u", "sec@retpw"]],
      ["postgres://u:pw@h?sslmode=require&password=x@secretpw", U, ["u", "pw", "x@secretpw"]],
      ["postgres://u:pw@h:5432/db?sslmode=require", "h:5432/db", ["u", "pw"]],
      ["postgres://h/d", "h/d", []],
      ["postgres://u:pw@[::1]:5432/d", "[::1]:5432/d", ["u", "pw"]],
    ];
    /** Every substring of 3 or more characters. */
    const pieces = (x: string) => {
      const all: string[] = [];
      for (let i = 0; i < x.length; i++) for (let j = i + 3; j <= x.length; j++) all.push(x.slice(i, j));
      return all;
    };
    for (const [url, shown, credentials] of table) {
      out = [];
      err = [];
      // Without --yes: the target is named and nothing connects.
      expect(await runUnfreeze(["ada", "--note", "x"], io({ env: { ...io().env, DATABASE_URL: url } })), url).toBe(1);
      expect(out, url).toEqual([`database: ${shown}`]);
      const printed = [...out, ...err].join("\n");
      for (const piece of credentials.flatMap(pieces)) expect(printed, `${url}: ${piece}`).not.toContain(piece);
      if (shown === U) expect(err.join("\n"), url).not.toMatch(/database above/);
    }
    // No URL at all: no target line, and no talk of one.
    out = [];
    err = [];
    expect(await runIdRelease(["bob", "--kind", "bvn", "--note", "x"], io({ env: {} }))).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("\n")).not.toMatch(/database above/);
  });

  it("an entry that throws prints the error's name only", async () => {
    const boom = async (): Promise<number> => {
      throw new TypeError("postgres://u:secretpw@h/d is broken");
    };
    expect(await main(boom, [], io())).toBe(1);
    expect(err).toEqual(["error: TypeError"]);
  });

  it("a failure after kyc:decide may have committed says to run it again, not that nothing changed", async () => {
    const env = { ...io().env, DATABASE_URL: "postgres://u:secretpw@127.0.0.1:1/none" };
    expect(await runKycDecide([newId(), "approve", "--note", "x"], io({ env }))).toBe(1);
    expect(err.join("\n")).toMatch(/may be partly applied; run the same command again to finish it/);
    expect(err.join("\n")).not.toMatch(/nothing was changed/);
    err = [];
    expect(await runCaseClose([newId(), "--note", "x"], io({ env }))).toBe(1);
    expect(err.join("\n")).toMatch(/nothing was changed/);
  });

  describe("kyc:decide on a recovery document", () => {
    const SECRET = "not-me-token-secret-0123456789abcdef";
    /** A recovery waiting on a document a person must decide (`review`), its new contact verified. */
    async function heldRecovery(): Promise<{ checkId: string; attemptId: string }> {
      const checkId = newId();
      const attemptId = newId();
      await uow.run(async (r) => {
        const [account] = await r.accounts.listBankAccountsPublic(ADA);
        await r.compliance.insertCheck({ id: checkId, userId: ADA, purpose: "recovery", kind: "document", number: null, providerRef: `doc_${checkId}`, status: "review", createdAt: NOW, decidedAt: null, pairCheckId: null, confirmVerdict: null });
        await r.compliance.openCase({ id: newId(), userId: ADA, kind: "document_review", subjectId: checkId, openedAt: NOW });
        await r.recovery.insertAttempt({ id: attemptId, tokenSha256: attemptId.replace(/-/g, "").padEnd(64, "0"), expiresAt: new Date(NOW.getTime() + 1_800_000), createdAt: NOW });
        await r.recovery.advanceAttempt(attemptId, "bank", { userId: ADA, bankAccountId: account?.id ?? null, step: "awaiting_review", documentCheckId: checkId, newContact: { kind: "phone", value: "+2348099999999" } });
      });
      return { checkId, attemptId };
    }
    const attemptRow = async (id: string) => (await t.owner<{ step: string; passed: boolean }[]>`select step, identity_passed_at is not null as passed from recovery_attempts where id = ${id}`)[0];

    it("approve without --yes prints what there is to decide on, masked, audits the read and decides nothing (C1)", async () => {
      const h = await heldRecovery();
      await t.owner`update identity_checks set provider_ref = ${`doc_${h.checkId}:approved`} where id = ${h.checkId}`;
      expect(await runKycDecide([h.checkId, "approve", "--note", "case 1"], io())).toBe(1);
      expect(out).toEqual([
        `database: ${target()}`,
        `document ${h.checkId} for recovery: review; vendor verdict approved`,
        "verified name: OKAFOR ADA CHIOMA",
        `recovery ${h.attemptId} at awaiting_review via document; bank 058 ···6789 (OKAFOR ADA CHIOMA)`,
        "call the account's contacts before approving: email a···@example.com",
      ]);
      expect(err.join("\n")).toMatch(/needs --yes/);
      expect(await attemptRow(h.attemptId)).toEqual({ step: "awaiting_review", passed: false });
      expect((await t.owner<{ status: string }[]>`select status from identity_checks where id = ${h.checkId}`)[0]?.status).toBe("review");
      expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "kyc:decide:read", subject_id: h.checkId, note: "case 1" }]);
      const printed = [...out, ...err].join("\n");
      for (const secret of ["0123456789", "ada@example.com", "+2348099999999"]) expect(printed).not.toContain(secret);
    });

    it("reject needs no --yes, and still prints and audits the read", async () => {
      const h = await heldRecovery();
      expect(await runKycDecide([h.checkId, "reject", "--note", "case 1"], io())).toBe(0);
      expect(out).toContain(`document ${h.checkId} for recovery: review; vendor verdict none`);
      expect(out).toContain(`check ${h.checkId} rejected`);
      expect((await audits()).map((a) => a.action)).toEqual(["kyc:decide:read", "kyc:decide:reject"]);
    });

    it("a Tier 3 document prints the verdict and the verified name, with no recovery lines", async () => {
      const checkId = newId();
      await uow.run((r) =>
        r.compliance.insertCheck({ id: checkId, userId: ADA, purpose: "tier3", kind: "document", number: null, providerRef: `doc_${checkId}:review`, status: "review", createdAt: NOW, decidedAt: null, pairCheckId: null, confirmVerdict: null }),
      );
      expect(await runKycDecide([checkId, "approve", "--note", "case 2"], io())).toBe(1);
      expect(out).toEqual([`database: ${target()}`, `document ${checkId} for tier3: review; vendor verdict review`, "verified name: OKAFOR ADA CHIOMA"]);
    });

    it("kyc:decide approve --yes leaves a pending recovery for the worker's sweep, which completes it", async () => {
      const h = await heldRecovery();
      expect(await runKycDecide([h.checkId, "approve", "--note", "looked at it", "--yes"], io())).toBe(0);
      expect(out).toContain(`check ${h.checkId} approved`);
      // Ops holds no not-me secret: it records the pass and changes nothing else.
      expect(await attemptRow(h.attemptId)).toEqual({ step: "awaiting_review", passed: true });
      expect(await t.owner`select 1 from contact_changes`).toHaveLength(0);
      // The worker's sweep, with its own secret, completes it.
      const deps = { uow, clock: new FixedClock(NOW), log: quiet, notMeTokenSecret: SECRET };
      expect(await completeAwaitingRecoveries({ uow, clock: new FixedClock(NOW), log: quiet, completeRecovery: (id) => completeRecovery(deps, id) })).toBe(true);
      expect(await attemptRow(h.attemptId)).toEqual({ step: "done", passed: true });
      expect(await t.owner`select kind, value from contacts where user_id = ${ADA} order by kind`).toEqual([
        { kind: "email", value: "ada@example.com" },
        { kind: "phone", value: "+2348099999999" },
      ]);
      expect(await t.owner`select attempt_id from contact_changes`).toEqual([{ attempt_id: h.attemptId }]);
      expect([...out, ...err].join("\n")).not.toContain("+2348099999999");
    });
  });
});

describe("ops recovery", () => {
  const SECRET = "not-me-token-secret-0123456789abcdef";
  const NEW_PHONE = "+2348099999999";
  const stepOf = async (id: string) => (await t.owner<{ step: string }[]>`select step from recovery_attempts where id = ${id}`)[0]?.step;
  const releasedAt = async (id: string) => (await t.owner<{ released_at: Date | null }[]>`select released_at from recovery_attempts where id = ${id}`)[0]?.released_at;
  const sweep = () =>
    completeAwaitingRecoveries({ uow, clock: new FixedClock(NOW), log: quiet, completeRecovery: (id) => completeRecovery({ uow, clock: new FixedClock(NOW), log: quiet, notMeTokenSecret: SECRET }, id) });

  /** A recovery of `userId` waiting at `step` (`awaiting_review` by default): identity proved, new contact verified. */
  async function attempt(userId: string, step: "awaiting_review" | "dead" | "done" = "awaiting_review", createdAt = NOW): Promise<string> {
    const id = newId();
    await uow.run(async (r) => {
      const [account] = await r.accounts.listBankAccountsPublic(userId);
      await r.recovery.insertAttempt({ id, tokenSha256: id.replace(/-/g, "").padEnd(64, "0"), expiresAt: new Date(createdAt.getTime() + 1_800_000), createdAt });
      await r.recovery.advanceAttempt(id, "bank", { userId, bankAccountId: account?.id ?? null, step, identityPassedAt: createdAt, newContact: { kind: "phone", value: NEW_PHONE } });
    });
    return id;
  }
  /** What a press of "It wasn't me" on Ada an hour ago leaves, the freeze already lifted: a contact change undone. */
  async function pressedAndUnfrozen(): Promise<void> {
    const id = newId();
    const at = new Date(NOW.getTime() - 3_600_000);
    await uow.run(async (r) => {
      await r.recovery.insertContactChange({
        id, userId: ADA, attemptId: newId(), oldContacts: [{ kind: "email", value: "ada@example.com" }], newContact: { kind: "email", value: "thief@new.example" },
        notMeTokenSha256: `nm-${id}`, notMeExpiresAt: new Date(at.getTime() + 2_592_000_000), holdUntil: new Date(at.getTime() - 1), createdAt: new Date(at.getTime() - 60_000),
      });
      await r.recovery.markUndone(id, at);
    });
  }

  describe("recovery:held", () => {
    it("lists held recoveries with the hold reason and a masked contact, never the contact", async () => {
      await pressedAndUnfrozen();
      const afterPress = await attempt(ADA);
      await t.owner`update users set frozen_at = ${NOW.toISOString()} where id = ${BOB}`;
      const frozen = await attempt(BOB);
      const dead = await attempt(ADA, "dead");
      expect(await runRecoveryHeld([], io())).toBe(0);
      const text = out.join("\n");
      expect(text).toContain(`attempt ${afterPress} user=${ADA} since=${NOW.toISOString()} via=identity identity=proved contact=···9999 hold=after_not_me`);
      expect(text).toContain(`attempt ${frozen} user=${BOB} since=${NOW.toISOString()} via=identity identity=proved contact=···9999 hold=frozen`);
      expect(text).not.toContain(dead);
      expect(out.at(-1)).toBe("2 recovery(ies) at awaiting_review");
      expect([...out, ...err].join("\n")).not.toContain(NEW_PHONE);
      // Nothing changes; the read opened contacts, so it is audited.
      expect([await stepOf(afterPress), await stepOf(frozen)]).toEqual(["awaiting_review", "awaiting_review"]);
      expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "recovery:held", subject_id: "list", note: null }]);
      // One user's only, audited with the user id and the note.
      out = [];
      expect(await runRecoveryHeld(["bob", "--note", "the owner called about a recovery"], io())).toBe(0);
      expect(out.join("\n")).toContain(`attempt ${frozen} `);
      expect(out.join("\n")).not.toContain(afterPress);
      expect(out.at(-1)).toBe("1 recovery(ies) at awaiting_review");
      expect((await audits()).at(-1)).toEqual({ actor: "ops-cli:tester", action: "recovery:held", subject_id: BOB, note: "the owner called about a recovery" });
    });

    it("needs the PII keys, takes at most one username, and refuses an unknown one", async () => {
      expect(await runRecoveryHeld(["ada", "bob"], io())).toBe(1);
      expect(await runRecoveryHeld(["nobody"], io())).toBe(1);
      expect(err.join("\n")).toMatch(/no such user/);
      expect(await runRecoveryHeld([], io({ env: { DATABASE_URL: t.ownerUrl, SETTLE_ENV: "production" } }))).toBe(1);
      expect(err.join("\n")).toMatch(/PII_KEYS/);
    });
  });

  describe("recovery:release", () => {
    it("release marks one attempt held after It wasn't me released, without a freeze, and the sweep completes it", async () => {
      await pressedAndUnfrozen();
      const held = await attempt(ADA);
      const other = await attempt(ADA);
      expect(await sweep()).toBe(true);
      expect(await stepOf(held)).toBe("awaiting_review");
      // Without --yes: the target is named and nothing changes.
      expect(await runRecoveryRelease([held, "--note", "called the old contact, the owner started it"], io())).toBe(1);
      expect(out).toEqual([`database: ${target()}`]);
      expect(err.join("\n")).toMatch(/--yes/);
      expect(await releasedAt(held)).toBeNull();
      out = [];
      err = [];
      expect(await runRecoveryRelease([held, "--note", "called the old contact, the owner started it", "--yes"], io())).toBe(0);
      expect(out).toEqual([`database: ${target()}`, `attempt ${held} released; the next sweep completes it`]);
      expect(await releasedAt(held)).toEqual(NOW);
      expect(await releasedAt(other)).toBeNull();
      expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "recovery:release", subject_id: held, note: "called the old contact, the owner started it" }]);
      expect(await sweep()).toBe(true);
      expect(await stepOf(held)).toBe("done");
      expect(await t.owner`select kind, value from contacts where user_id = ${ADA} order by kind`).toEqual([
        { kind: "email", value: "ada@example.com" },
        { kind: "phone", value: NEW_PHONE },
      ]);
      // Only the one released: the other attempt is still held (by the new change's hold now, too).
      expect(await stepOf(other)).toBe("awaiting_review");
      expect([...out, ...err].join("\n")).not.toContain(NEW_PHONE);
    });

    it("release refuses an attempt that isn't held, is dead or done, was already released, or is on a frozen account, and writes nothing more", async () => {
      const notHeld = await attempt(ADA);
      expect(await runRecoveryRelease([notHeld, "--note", "x", "--yes"], io())).toBe(1);
      expect(err.join("\n")).toMatch(/not held after "It wasn't me"/);
      await pressedAndUnfrozen();
      for (const step of ["dead", "done"] as const) {
        err = [];
        const ended = await attempt(ADA, step);
        expect(await runRecoveryRelease([ended, "--note", "x", "--yes"], io()), step).toBe(1);
        expect(err.join("\n")).toContain(`is ${step}`);
        expect(await releasedAt(ended)).toBeNull();
      }
      // Past the 7-day bound the sweep ends it: nothing to release.
      err = [];
      const old = await attempt(ADA, "awaiting_review", new Date(NOW.getTime() - 8 * 86_400_000));
      expect(await runRecoveryRelease([old, "--note", "x", "--yes"], io())).toBe(1);
      expect(err.join("\n")).toMatch(/older than 7 days/);
      const held = await attempt(ADA);
      // The note guards, on a held attempt not yet released.
      err = [];
      expect(await runRecoveryRelease([held, "--yes"], io())).toBe(1);
      expect(err.join("\n")).toMatch(/--note is required/);
      err = [];
      expect(await runRecoveryRelease([held, "--note", "called +2348031234567", "--yes"], io())).toBe(1);
      expect(err.join("\n")).toMatch(/--note must not carry an ID, account or phone number/);
      expect(await releasedAt(held)).toBeNull();
      expect(await runRecoveryRelease([held, "--note", "x", "--yes"], io())).toBe(0);
      err = [];
      expect(await runRecoveryRelease([held, "--note", "again", "--yes"], io())).toBe(1);
      expect(err.join("\n")).toMatch(/already released/);
      // A frozen account: ops unfreeze --release-recovery <attemptId> is the command.
      err = [];
      await t.owner`update users set frozen_at = ${NOW.toISOString()} where id = ${ADA}`;
      const frozen = await attempt(ADA);
      expect(await runRecoveryRelease([frozen, "--note", "x", "--yes"], io())).toBe(1);
      expect(err.join("\n")).toContain(`--release-recovery ${frozen}`);
      expect(await releasedAt(frozen)).toBeNull();
      // Unknown or malformed ids.
      expect(await runRecoveryRelease([newId(), "--note", "x", "--yes"], io())).toBe(1);
      expect(await runRecoveryRelease(["not-an-id", "--note", "x", "--yes"], io())).toBe(1);
      expect(await runRecoveryRelease([held, "--yes"], io())).toBe(1);
      expect(await runRecoveryRelease([held, "--note", "x", "--yes"], io({ env: { DATABASE_URL: t.ownerUrl, SETTLE_ENV: "production" } }))).toBe(1);
      expect(err.join("\n")).toMatch(/PII_KEYS/);
      expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "recovery:release", subject_id: held, note: "x" }]);
    });
  });

  describe("recovery:reset-bank", () => {
    const BANK = { bankCode: "058", accountNumber: "0123456789" };
    const OTHER_ACCOUNT = "0123456780";

    it("reset-bank clears the bank account's recovery limits so its owner can try again today, and audits it", async () => {
      // Ada holds a verified BVN: a recovery try with it passes, with no provider call.
      await uow.run(async (r) => {
        await r.compliance.claimVerifiedId("bvn", BVN, ADA, NOW);
        await r.compliance.setIdNumber(ADA, "bvn", BVN, NOW);
      });
      const clock = new FixedClock(NOW);
      const deps = { uow, clock, log: quiet, kyc: createFakeKyc({ store: memoryStore() }), notMeTokenSecret: SECRET } as unknown as RecoveryDeps;
      /** An attempt past the bank step on Ada's account, and its token. */
      const atIdentity = async (): Promise<string> => {
        const token = newId();
        const id = newId();
        await uow.run(async (r) => {
          const [account] = await r.accounts.listBankAccountsPublic(ADA);
          await r.recovery.insertAttempt({ id, tokenSha256: createHash("sha256").update(token).digest("hex"), expiresAt: new Date(NOW.getTime() + 3_600_000), createdAt: NOW });
          await r.recovery.advanceAttempt(id, "bank", { step: "identity", bank: BANK, userId: ADA, bankAccountId: account?.id ?? null });
        });
        return token;
      };
      const checks = async () => (await t.owner<{ n: number }[]>`select count(*)::int as n from identity_checks`)[0]?.n;
      // Someone who knows the account spends its 3 tries for the day, a minute apart.
      const stranger = await atIdentity();
      for (let i = 0; i < 3; i++) {
        expect((await recoveryIdentity(deps, stranger, { kind: "bvn", number: "22345678900" })).kind).toBe("rejected");
        clock.advance(61_000);
      }
      // Each answered try wrote a row, and spent the try cap and the minute guard (3 events each).
      expect(await checks()).toBe(3);
      // The owner's own try is now refused before any comparison: no row is written.
      const owner = await atIdentity();
      expect(await recoveryIdentity(deps, owner, { kind: "bvn", number: BVN })).toMatchObject({ kind: "rejected", code: "RECOVERY_NO_MATCH" });
      expect(await checks()).toBe(3);

      // Another bank account's recovery limits and a limit outside recovery, which the reset must not touch.
      const cipher = createFieldCipher({ current: "k1", keys: { k1: KEY } });
      const spared = [...recoveryBankBuckets(recoveryBankKey(cipher, "044", BANK.accountNumber)), `kyc:calls:${ADA}`];
      for (const bucket of spared) await t.owner`insert into rate_events (bucket, at) values (${bucket}, ${NOW.toISOString()})`;
      const sparedLeft = async () => (await t.owner<{ n: number }[]>`select count(*)::int as n from rate_events where bucket in ${t.owner(spared)}`)[0]?.n;

      // Without --yes: the target is named and nothing changes.
      expect(await runRecoveryResetBank([BANK.bankCode, BANK.accountNumber, "--note", "the owner called from the old phone"], io())).toBe(1);
      expect(out).toEqual([`database: ${target()}`]);
      expect(err.join("\n")).toMatch(/--yes/);
      // Another account of the same bank has nothing recorded: refused, nothing changes.
      out = [];
      err = [];
      expect(await runRecoveryResetBank([BANK.bankCode, OTHER_ACCOUNT, "--note", "the owner called from the old phone", "--yes"], io())).toBe(1);
      expect(err.join("\n")).toMatch(/no recovery limits recorded/);
      expect(await audits()).toEqual([]);

      out = [];
      err = [];
      expect(await runRecoveryResetBank([BANK.bankCode, BANK.accountNumber, "--note", "the owner called from the old phone", "--yes"], io())).toBe(0);
      expect(out).toEqual([`database: ${target()}`, `bank ${BANK.bankCode}: 6 recovery limit event(s) cleared`]);
      const [row] = await t.owner<{ bank_key: string }[]>`select distinct bank_key from recovery_attempts where bank_key is not null`;
      expect(await audits()).toEqual([{ actor: "ops-cli:tester", action: "recovery:reset-bank", subject_id: row?.bank_key, note: "the owner called from the old phone" }]);
      expect(JSON.stringify([out, err, await audits()])).not.toContain(BANK.accountNumber);
      expect(await sparedLeft()).toBe(spared.length);

      // The owner's attempt can try again today, and passes.
      expect(await recoveryIdentity(deps, owner, { kind: "bvn", number: BVN })).toEqual({ kind: "ok", value: { step: "contact" } });
    });

    it("refuses a malformed bank code or account number, a missing note or an account number in it", async () => {
      // The account has recovery limits recorded: each refusal below must leave them.
      const buckets = recoveryBankBuckets(recoveryBankKey(createFieldCipher({ current: "k1", keys: { k1: KEY } }), "058", "0123456789"));
      for (const bucket of buckets) await t.owner`insert into rate_events (bucket, at) values (${bucket}, ${NOW.toISOString()})`;
      const left = async () => (await t.owner<{ n: number }[]>`select count(*)::int as n from rate_events where bucket like 'recovery:%'`)[0]?.n;
      const cases: Array<[string[], string]> = [
        [["58x", "0123456789", "--note", "x", "--yes"], "the bank code is 3 to 6 digits and the account number 10 digits"],
        [["058", "123", "--note", "x", "--yes"], "the bank code is 3 to 6 digits and the account number 10 digits"],
        [["058", "--note", "x", "--yes"], "expected a bank code and an account number"],
        [["058", "0123456789", "--yes"], "--note is required"],
        [["058", "0123456789", "--note", "acct 0123456789", "--yes"], "--note must not carry an ID, account or phone number"],
      ];
      for (const [argv, message] of cases) {
        err = [];
        expect(await runRecoveryResetBank(argv, io()), argv.join(" ")).toBe(1);
        expect(err.join("\n"), argv.join(" ")).toContain(message);
        expect(await left(), argv.join(" ")).toBe(buckets.length);
        expect(err.join("\n")).not.toContain("0123456789");
      }
      expect(await audits()).toEqual([]);
    });

    it("reset-bank needs the PII keys to find the bank account's key", async () => {
      expect(await runRecoveryResetBank(["058", "0123456789", "--note", "x", "--yes"], io({ env: { DATABASE_URL: t.ownerUrl, SETTLE_ENV: "production" } }))).toBe(1);
      expect(err.join("\n")).toMatch(/PII_KEYS/);
    });
  });
});

describe("ops admin:invite", () => {
  const ADMIN_ORIGIN = "https://admin.settle.test";
  const adminIo = (over: Partial<CliIo["env"]> = {}): CliIo => io({ env: { DATABASE_URL: t.ownerUrl, SETTLE_ENV: "ci", ADMIN_ORIGIN, ...over } });
  const argv = ["owner@settle.test", "--name", "Olu", "--role", "owner", "--note", "First owner of the console", "--yes"];
  const teamAudits = () =>
    t.owner<{ actor: string; action: string; subject_id: string; note: string | null; category: string | null }[]>`select actor, action, subject_id, note, category from ops_audit where action like 'admin:%' order by at, id`;

  it("ops:admin:invite prints a join link once and audits it", async () => {
    expect(await runAdminInvite(argv, adminIo())).toBe(0);
    const links = out.filter((l) => l.startsWith("join link (48 hours, once): "));
    expect(links).toHaveLength(1);
    const link = links[0]?.slice("join link (48 hours, once): ".length) ?? "";
    expect(link).toMatch(/^https:\/\/admin\.settle\.test\/admin\/join#t=[A-Za-z0-9_-]{43}$/);
    const token = new URLSearchParams(new URL(link).hash.slice(1)).get("t") ?? "";
    // Printed on stdout once, never on stderr, and only its hash is stored.
    expect(out.join("\n").split(token)).toHaveLength(2);
    expect(err.join("\n")).not.toContain(token);
    const [a] = await t.owner<{ id: string; email: string; name: string; role: string; status: string }[]>`select id, email, name, role, status from admins`;
    expect(a).toMatchObject({ email: "owner@settle.test", name: "Olu", role: "owner", status: "invited" });
    const [inv] = await t.owner<{ token_sha256: Buffer }[]>`select token_sha256 from admin_invites`;
    expect(inv?.token_sha256.equals(createHash("sha256").update(token).digest())).toBe(true);
    expect(await teamAudits()).toEqual([{ actor: "ops-cli:tester", action: "admin:invite", subject_id: a?.id, note: "First owner of the console", category: "TEAM" }]);
  });

  it("names the database and needs --yes; changes nothing without it", async () => {
    expect(await runAdminInvite(argv.filter((a) => a !== "--yes"), adminIo())).toBe(1);
    expect(out).toContain(`database: ${target()}`);
    expect(out.join("\n")).not.toContain("join link");
    expect(await t.owner`select id from admins`).toEqual([]);
  });

  it("refuses a bad role, a missing name, a note with personal data, a missing ADMIN_ORIGIN, and re-inviting an active admin", async () => {
    const bad: Array<[string[], string]> = [
      [["owner@settle.test", "--name", "Olu", "--role", "boss", "--note", "x", "--yes"], "--role"],
      [["owner@settle.test", "--role", "owner", "--note", "x", "--yes"], "--name"],
      [["owner@settle.test", "--name", "Olu", "--role", "owner", "--note", "call +2348031234567", "--yes"], "--note"],
      [["--name", "Olu", "--role", "owner", "--note", "x", "--yes"], "email"],
    ];
    for (const [a, word] of bad) {
      err = [];
      expect(await runAdminInvite(a, adminIo()), a.join(" ")).toBe(1);
      expect(err.join("\n"), a.join(" ")).toContain(word);
    }
    err = [];
    expect(await runAdminInvite(argv, adminIo({ ADMIN_ORIGIN: undefined }))).toBe(1);
    expect(err.join("\n")).toContain("ADMIN_ORIGIN");
    expect(await t.owner`select id from admins`).toEqual([]);
    await t.owner`insert into admins (id, email, name, role, status, created_at) values (${ADA}, 'owner@settle.test', 'Olu', 'owner', 'active', now())`;
    out = [];
    err = [];
    expect(await runAdminInvite(argv, adminIo())).toBe(1);
    expect(err.join("\n")).toContain("already an active admin");
    expect(out.join("\n")).not.toContain("join link");
    expect(await teamAudits()).toEqual([]);
  });
});
