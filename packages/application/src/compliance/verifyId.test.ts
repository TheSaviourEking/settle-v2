import { createFakeKyc, createFakeScreening, FixedClock, memoryStore, type FakeKyc, type FakeScreening } from "@settle/fakes";
import { createUnitOfWork } from "@settle/persistence";
import { testCipher, useTestDb } from "@settle/persistence/testing";
import { newId, type Outcome } from "@settle/contracts";
import type { KycProvider, Logger } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { NOTIFY_COMPLIANCE } from "./notices.js";
import { applyTier2, verifyTier2, type VerifyIdDeps } from "./verifyId.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const BOB = "0192f0a0-0000-7000-8000-0000000000b2";
const NOW = new Date("2026-12-08T10:00:00Z");
const BVN = "22345678901";
const NIN = "12345678902";
const ADA_NAME = { first: "Ada", middle: "Chioma", last: "Okafor" };
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: true, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true };

let clock: FixedClock;
let kyc: FakeKyc;
let screening: FakeScreening;
let lookups: number;

async function config(kind: string, version: number, value: unknown) {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${t.owner.json(value as never)}, '1970-01-01', 'seed', 'test')`;
}

beforeEach(async () => {
  clock = new FixedClock(NOW);
  kyc = createFakeKyc({ store: memoryStore() });
  screening = createFakeScreening({ store: memoryStore() });
  lookups = 0;
  await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada', 'ready', 1), (${BOB}, 'bob', 'Bob', 'ready', 1)`;
  await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA}), ('email', 'bob@example.com', ${BOB})`;
  await t.uow.run(async (r) => {
    await r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "OKAFOR ADA CHIOMA", verified: true, now: NOW });
    await r.accounts.insertBankAccount({ userId: BOB, bankCode: "058", accountNumber: "0123456780", accountName: "OKAFOR ADA", verified: true, now: NOW });
  });
  await config("limit_tiers", 1, LIMITS);
  await config("feature_flags", 1, FLAGS);
  await kyc.setIdentity("bvn", BVN, ADA_NAME);
  await kyc.setIdentity("nin", NIN, ADA_NAME);
});

const counted = (k: KycProvider): KycProvider => ({
  ...k,
  lookupId: (i) => {
    lookups += 1;
    return k.lookupId(i);
  },
});
const silent: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => silent };
const deps = (over: Partial<VerifyIdDeps> = {}): VerifyIdDeps => ({ uow: t.uow, clock, kyc: counted(kyc), screening, log: silent, ...over });
const codeOf = (o: Outcome<unknown>) => (o.kind === "rejected" ? o.code : o.kind);

const tierOf = async (id: string) => (await t.owner<{ tier: number }[]>`select tier from users where id = ${id}`)[0]?.tier;
const verifiedIds = () => t.owner<{ kind: string; user_id: string }[]>`select kind, user_id from verified_ids order by user_id, kind`;
const checks = (userId = ADA) => t.owner<{ id: string; status: string; kind: string; purpose: string }[]>`select id, status, kind, purpose from identity_checks where user_id = ${userId} order by created_at, id`;
const outbox = () => t.owner<{ topic: string; key: string; payload: Record<string, unknown> }[]>`select topic, key, payload from outbox where topic = ${NOTIFY_COMPLIANCE} order by created_at, id`;
const openCases = (userId = ADA) => t.owner<{ kind: string; subject_id: string }[]>`select kind, subject_id from compliance_cases where user_id = ${userId} and status = 'open'`;

async function setFlags(over: Partial<typeof FLAGS>) {
  await config("feature_flags", 2, { ...FLAGS, ...over });
}

describe("verifyTier2", () => {
  it("a matching BVN raises the tier and sends identity_verified", async () => {
    const r = await verifyTier2(deps(), ADA, { kind: "bvn", number: BVN });
    expect(r).toEqual({ kind: "ok", value: { tier: 2 } });
    expect(await tierOf(ADA)).toBe(2);
    expect(await verifiedIds()).toEqual([{ kind: "bvn", user_id: ADA }]);
    const [check] = await checks();
    expect(check).toMatchObject({ status: "matched", kind: "bvn", purpose: "tier2" });
    expect(await t.uow.run((r) => r.compliance.idNumberMatches(ADA, "bvn", BVN))).toBe("match");
    const sent = await outbox();
    expect(sent).toEqual([
      {
        topic: NOTIFY_COMPLIANCE,
        key: `identity_verified:${check?.id}`,
        payload: { template: "identity_verified", userId: ADA, checkId: check?.id, kind: "bvn", tier: 2, verifiedAt: NOW.toISOString() },
      },
    ]);
    expect(JSON.stringify(sent)).not.toContain(BVN);
  });

  it("a NIN works the same", async () => {
    expect(await verifyTier2(deps(), ADA, { kind: "nin", number: NIN })).toEqual({ kind: "ok", value: { tier: 2 } });
    expect(await tierOf(ADA)).toBe(2);
    expect(await verifiedIds()).toEqual([{ kind: "nin", user_id: ADA }]);
    expect((await outbox()).map((m) => m.payload["kind"])).toEqual(["nin"]);
  });

  it("a mismatched name is ID_MISMATCH and the tier stays 1", async () => {
    await kyc.setIdentity("bvn", BVN, { first: "Chidi", middle: null, last: "Okafor" });
    expect(codeOf(await verifyTier2(deps(), ADA, { kind: "bvn", number: BVN }))).toBe("ID_MISMATCH");
    expect(await tierOf(ADA)).toBe(1);
    expect(await verifiedIds()).toEqual([]);
    expect((await checks()).map((c) => c.status)).toEqual(["mismatch"]);
    expect(await outbox()).toEqual([]);
  });

  it("an unverified bank account's name never matches", async () => {
    await t.owner`update bank_accounts set verified = false where user_id = ${ADA}`;
    expect(codeOf(await verifyTier2(deps(), ADA, { kind: "bvn", number: BVN }))).toBe("ID_MISMATCH");
    expect(await tierOf(ADA)).toBe(1);
  });

  it("a number verified on another account is ID_IN_USE", async () => {
    expect(codeOf(await verifyTier2(deps(), BOB, { kind: "bvn", number: BVN }))).toBe("ok");
    const r = await verifyTier2(deps(), ADA, { kind: "bvn", number: BVN });
    expect(codeOf(r)).toBe("ID_IN_USE");
    expect(r.kind === "rejected" && r.message).not.toContain(BVN);
    expect(await tierOf(ADA)).toBe(1);
    expect(await verifiedIds()).toEqual([{ kind: "bvn", user_id: BOB }]);
    expect((await checks()).map((c) => c.status)).toEqual(["mismatch"]);
    expect(await t.uow.run((r) => r.compliance.kycStatus(ADA))).toEqual({ hasBvn: false, hasNin: false, hasAddress: false });
    expect((await outbox()).map((m) => m.payload["userId"])).toEqual([BOB]);
  });

  it("an unknown number is ID_NOT_FOUND and spends an attempt", async () => {
    expect(codeOf(await verifyTier2(deps(), ADA, { kind: "bvn", number: "33345678901" }))).toBe("ID_NOT_FOUND");
    expect((await checks()).map((c) => c.status)).toEqual(["not_found"]);
    expect(await tierOf(ADA)).toBe(1);
  });

  it("an unknown lookup spends no attempt", async () => {
    // The fake answers unknown for a number ending 99.
    for (let i = 0; i < 4; i++) {
      expect(codeOf(await verifyTier2(deps(), ADA, { kind: "bvn", number: "22345678999" }))).toBe("VERIFICATION_UNAVAILABLE");
    }
    expect(lookups).toBe(4);
    expect(await checks()).toEqual([]);
    expect(codeOf(await verifyTier2(deps(), ADA, { kind: "bvn", number: BVN }))).toBe("ok");
  });

  it("an unknown screen spends no attempt and raises nothing", async () => {
    await screening.setUnrecognisedPersonResult("Okafor");
    expect(codeOf(await verifyTier2(deps(), ADA, { kind: "bvn", number: BVN }))).toBe("VERIFICATION_UNAVAILABLE");
    expect(await checks()).toEqual([]);
    expect(await verifiedIds()).toEqual([]);
    expect(await tierOf(ADA)).toBe(1);
  });

  it("screening review holds the tier and records nothing", async () => {
    await screening.flagPerson("Okafor", "review");
    const r = await verifyTier2(deps(), ADA, { kind: "bvn", number: BVN });
    expect(r).toEqual({ kind: "ok", value: { review: true } });
    expect(await verifiedIds()).toEqual([]);
    expect(await tierOf(ADA)).toBe(1);
    expect(await t.uow.run((r) => r.compliance.kycStatus(ADA))).toEqual({ hasBvn: false, hasNin: false, hasAddress: false });
    const [check] = await checks();
    expect(check).toMatchObject({ status: "screen_review", kind: "bvn" });
    expect(await openCases()).toEqual([{ kind: "person_screen", subject_id: check?.id }]);
    expect((await outbox()).map((m) => m.payload)).toEqual([{ template: "verification_review", userId: ADA, checkId: check?.id }]);

    const before = lookups;
    expect(codeOf(await verifyTier2(deps(), ADA, { kind: "nin", number: NIN }))).toBe("VERIFICATION_IN_REVIEW");
    expect(lookups).toBe(before);
    expect(await checks()).toHaveLength(1);
  });

  it("a blocked screen is held for review the same way", async () => {
    await screening.flagPerson("Okafor", "blocked");
    expect(await verifyTier2(deps(), ADA, { kind: "bvn", number: BVN })).toEqual({ kind: "ok", value: { review: true } });
    expect(await tierOf(ADA)).toBe(1);
    expect((await openCases()).map((c) => c.kind)).toEqual(["person_screen"]);
  });

  it("an open document review also answers VERIFICATION_IN_REVIEW with no lookup", async () => {
    await t.uow.run((r) => r.compliance.openCase({ id: newId(), userId: ADA, kind: "document_review", subjectId: newId(), openedAt: NOW }));
    expect(codeOf(await verifyTier2(deps(), ADA, { kind: "bvn", number: BVN }))).toBe("VERIFICATION_IN_REVIEW");
    expect(lookups).toBe(0);
  });

  it("applyTier2 on a screen_review check raises the tier once", async () => {
    await screening.flagPerson("Okafor", "review");
    await verifyTier2(deps(), ADA, { kind: "bvn", number: BVN });
    const [check] = await checks();
    if (!check) throw new Error("no check");
    expect(await applyTier2(deps(), check.id)).toEqual({ kind: "ok", value: { tier: 2 } });
    expect(await applyTier2(deps(), check.id)).toEqual({ kind: "ok", value: { tier: 2 } });
    expect(await verifiedIds()).toEqual([{ kind: "bvn", user_id: ADA }]);
    expect(await tierOf(ADA)).toBe(2);
    expect((await checks()).map((c) => c.status)).toEqual(["matched"]);
    expect((await outbox()).map((m) => m.payload["template"])).toEqual(["verification_review", "identity_verified"]);
  });

  it("applyTier2 refuses ID_IN_USE once the number was verified elsewhere, and the check is a mismatch", async () => {
    await screening.flagPerson("Okafor", "review");
    await verifyTier2(deps(), ADA, { kind: "bvn", number: BVN });
    const [check] = await checks();
    if (!check) throw new Error("no check");
    await screening.unflagPerson("Okafor");
    expect(codeOf(await verifyTier2(deps(), BOB, { kind: "bvn", number: BVN }))).toBe("ok");
    expect(codeOf(await applyTier2(deps(), check.id))).toBe("ID_IN_USE");
    expect((await checks()).map((c) => c.status)).toEqual(["mismatch"]);
    expect(await tierOf(ADA)).toBe(1);
    expect(codeOf(await applyTier2(deps(), check.id))).toBe("CONFLICT");
  });

  it("applyTier2 on an unknown or non-ID check is NOT_FOUND", async () => {
    expect(codeOf(await applyTier2(deps(), newId()))).toBe("NOT_FOUND");
    expect(codeOf(await applyTier2(deps(), "not-a-uuid"))).toBe("NOT_FOUND");
    const doc = newId();
    await t.uow.run((r) => r.compliance.insertCheck({ id: doc, userId: ADA, purpose: "tier3", kind: "document", number: null, providerRef: null, status: "pending", createdAt: NOW, decidedAt: null }));
    expect(codeOf(await applyTier2(deps(), doc))).toBe("NOT_FOUND");
  });

  it("a fourth lookup in one Lagos day is RATE_LIMITED", async () => {
    await kyc.setIdentity("bvn", BVN, { first: "Chidi", middle: null, last: "Okafor" });
    for (let i = 0; i < 3; i++) expect(codeOf(await verifyTier2(deps(), ADA, { kind: "bvn", number: BVN }))).toBe("ID_MISMATCH");
    expect(lookups).toBe(3);
    expect(codeOf(await verifyTier2(deps(), ADA, { kind: "nin", number: NIN }))).toBe("RATE_LIMITED");
    expect(lookups).toBe(3);
    // The cap is per Lagos day: 23:00 UTC is midnight in Lagos.
    clock.advance(13 * 3_600_000);
    expect(codeOf(await verifyTier2(deps(), ADA, { kind: "nin", number: NIN }))).toBe("ok");
  });

  it("recovery lookups count toward the cap", async () => {
    await t.uow.run(async (r) => {
      for (let i = 0; i < 3; i++) {
        await r.compliance.insertCheck({ id: newId(), userId: ADA, purpose: "recovery", kind: "nin", number: NIN, providerRef: null, status: "mismatch", createdAt: NOW, decidedAt: NOW });
      }
    });
    expect(codeOf(await verifyTier2(deps(), ADA, { kind: "bvn", number: BVN }))).toBe("RATE_LIMITED");
    expect(lookups).toBe(0);
  });

  it("document checks do not count toward the lookup cap", async () => {
    await t.uow.run(async (r) => {
      for (let i = 0; i < 3; i++) {
        await r.compliance.insertCheck({ id: newId(), userId: ADA, purpose: "tier3", kind: "document", number: null, providerRef: null, status: "rejected", createdAt: NOW, decidedAt: NOW });
      }
    });
    expect(codeOf(await verifyTier2(deps(), ADA, { kind: "bvn", number: BVN }))).toBe("ok");
  });

  it("a tier 3 user verifying again gets ok with tier 3", async () => {
    await t.owner`update users set tier = 3 where id = ${ADA}`;
    expect(await verifyTier2(deps(), ADA, { kind: "bvn", number: BVN })).toEqual({ kind: "ok", value: { tier: 3 } });
    expect(lookups).toBe(0);
    expect(await checks()).toEqual([]);
  });

  it("tier2Enabled off is TIER_OFF", async () => {
    await setFlags({ tier2Enabled: false });
    expect(codeOf(await verifyTier2(deps(), ADA, { kind: "bvn", number: BVN }))).toBe("TIER_OFF");
    expect(lookups).toBe(0);
    expect(await tierOf(ADA)).toBe(1);
  });

  it("a number that is not 11 digits is VALIDATION, with no lookup", async () => {
    for (const number of ["2234567890", "223456789012", "2234567890a", " 22345678901", ""]) {
      expect(codeOf(await verifyTier2(deps(), ADA, { kind: "bvn", number }))).toBe("VALIDATION");
    }
    expect(codeOf(await verifyTier2(deps(), ADA, { kind: "passport" as "bvn", number: BVN }))).toBe("VALIDATION");
    expect(lookups).toBe(0);
  });

  it("two verifications at once raise the tier once", async () => {
    const [a, b] = await Promise.all([verifyTier2(deps(), ADA, { kind: "bvn", number: BVN }), verifyTier2(deps(), ADA, { kind: "bvn", number: BVN })]);
    expect([codeOf(a), codeOf(b)]).toEqual(["ok", "ok"]);
    expect(await verifiedIds()).toEqual([{ kind: "bvn", user_id: ADA }]);
    expect(await tierOf(ADA)).toBe(2);
    expect((await outbox()).map((m) => m.payload["template"])).toEqual(["identity_verified"]);
  });

  it("the number never appears in logs", async () => {
    const lines: unknown[] = [];
    const log: Logger = {
      info: (event, fields) => void lines.push({ event, ...fields }),
      warn: (event, fields) => void lines.push({ event, ...fields }),
      error: (event, fields) => void lines.push({ event, ...fields }),
      child: () => log,
    };
    const uow = createUnitOfWork(t.db, { cipher: testCipher(), log });
    const d = deps({ uow, log });
    await verifyTier2(d, ADA, { kind: "bvn", number: "33345678901" }); // not found
    await verifyTier2(d, ADA, { kind: "bvn", number: "22345678999" }); // unknown
    await screening.flagPerson("Okafor", "review");
    await verifyTier2(d, ADA, { kind: "bvn", number: BVN }); // review: opens a case (alerted)
    const [check] = await checks().then((c) => c.filter((x) => x.status === "screen_review"));
    await applyTier2(d, check?.id ?? "");
    await verifyTier2(d, BOB, { kind: "bvn", number: BVN }); // in use
    expect(lines.length).toBeGreaterThan(0);
    const text = JSON.stringify(lines);
    for (const n of [BVN, "33345678901", "22345678999", "Okafor", "OKAFOR"]) expect(text).not.toContain(n);
  });
});
