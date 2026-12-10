import { createFakeKyc, createFakeScreening, FixedClock, memoryStore, type FakeKyc, type FakeScreening } from "@settle/fakes";
import { createUnitOfWork } from "@settle/persistence";
import { testCipher, useTestDb } from "@settle/persistence/testing";
import { newId, rejected, unknown, type Outcome } from "@settle/contracts";
import { lagosDayStart, missingTier2Ids } from "@settle/domain";
import type { KycProvider, Logger, ScreeningProvider, UnitOfWork } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { detailOf } from "../payouts/refusal.js";
import { settleCheck } from "./documentPoll.js";
import { limitsView } from "./limits.js";
import { NOTIFY_COMPLIANCE } from "./notices.js";
import { applyTier2, IN_REVIEW_CASES, verifyTier2, type VerifyIdDeps } from "./verifyId.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const BOB = "0192f0a0-0000-7000-8000-0000000000b2";
const NOW = new Date("2026-12-08T10:00:00Z");
const BVN = "22345678901";
const NIN = "12345678902";
const IDS = { nin: NIN, bvn: BVN };
const ADA_NAME = { first: "Ada", middle: "Chioma", last: "Okafor" };
/** Another person: a different first name, last name and date of birth, so the BVN confirms as `no_match`. */
const OTHER = { first: "Chidi", middle: null, last: "Eze" };
const OTHER_DOB = "1985-05-05";
const ADDRESS = { line1: "12 Admiralty Way", city: "Lekki", state: "Lagos", country: "NG" as const };
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: true, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true };

const SAFE = "Your balance and limits are unchanged.";
const DAILY = `You've used today's tries. You can try again after midnight, Lagos time. ${SAFE} Getting paid is never paused by a limit.`;
const CALLS_USED = `You've reached the most checks we can run for you in a day. Try again in 24 hours. ${SAFE} Getting paid is never paused by a limit.`;
const WAIT = `Wait a minute and try again. ${SAFE}`;

let clock: FixedClock;
let kyc: FakeKyc;
let screening: FakeScreening;
let calls: { lookup: number; confirm: number; screen: number };

async function config(kind: string, version: number, value: unknown) {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${t.owner.json(value as never)}, '1970-01-01', 'seed', 'test')`;
}

beforeEach(async () => {
  clock = new FixedClock(NOW);
  kyc = createFakeKyc({ store: memoryStore() });
  screening = createFakeScreening({ store: memoryStore() });
  calls = { lookup: 0, confirm: 0, screen: 0 };
  await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada', 'ready', 1), (${BOB}, 'bob', 'Bob', 'ready', 1)`;
  await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA}), ('email', 'bob@example.com', ${BOB})`;
  await t.uow.run(async (r) => {
    await r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "OKAFOR ADA CHIOMA", verified: true, now: NOW });
    await r.accounts.insertBankAccount({ userId: BOB, bankCode: "058", accountNumber: "0123456780", accountName: "OKAFOR ADA", verified: true, now: NOW });
  });
  await config("limit_tiers", 1, LIMITS);
  await config("feature_flags", 1, FLAGS);
  await config("risk_settings", 1, RISK);
  // The same person behind both IDs: the same name and the default date of birth.
  await kyc.setIdentity("bvn", BVN, ADA_NAME);
  await kyc.setIdentity("nin", NIN, ADA_NAME);
});

const counted = (k: KycProvider): KycProvider => ({
  ...k,
  lookupId: (i) => {
    calls.lookup += 1;
    return k.lookupId(i);
  },
  confirmId: (i) => {
    calls.confirm += 1;
    return k.confirmId(i);
  },
});
const screened = (s: ScreeningProvider): ScreeningProvider => ({
  ...s,
  screenPerson: (i) => {
    calls.screen += 1;
    return s.screenPerson(i);
  },
});
const silent: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => silent };
const deps = (over: Partial<VerifyIdDeps> = {}): VerifyIdDeps => ({ uow: t.uow, clock, kyc: counted(kyc), screening: screened(screening), log: silent, ...over });
const codeOf = (o: Outcome<unknown>) => (o.kind === "rejected" ? o.code : o.kind);
const messageOf = (o: Outcome<unknown>) => (o.kind === "rejected" ? o.message : null);
const callCount = () => calls.lookup + calls.confirm + calls.screen;
/** One try in flight per user per 60 s (the in-flight guard): sequential tries in a test wait past it. */
const later = () => clock.advance(61_000);

const tierOf = async (id: string) => (await t.owner<{ tier: number }[]>`select tier from users where id = ${id}`)[0]?.tier;
const verifiedIds = () => t.owner<{ kind: string; user_id: string }[]>`select kind, user_id from verified_ids order by user_id, kind`;
/** A try's NIN row comes before its BVN row. */
const checks = (userId = ADA) =>
  t.owner<{ id: string; status: string; kind: string; purpose: string; pair_check_id: string | null; confirm_verdict: string | null }[]>`
    select id, status, kind, purpose, pair_check_id, confirm_verdict from identity_checks where user_id = ${userId}
    order by created_at, pair_check_id is not null, id`;
const outbox = () => t.owner<{ topic: string; key: string; payload: Record<string, unknown> }[]>`select topic, key, payload from outbox where topic = ${NOTIFY_COMPLIANCE} order by created_at, id`;
const openCases = (userId = ADA) => t.owner<{ id: string; kind: string; subject_id: string }[]>`select id, kind, subject_id from compliance_cases where user_id = ${userId} and status = 'open' order by kind`;
const allCases = (userId = ADA) => t.owner<{ kind: string }[]>`select kind from compliance_cases where user_id = ${userId}`;
const tries = (userId = ADA) => t.uow.run((r) => r.compliance.countChecksSince(userId, "tier2", ["bvn", "nin"], lagosDayStart(clock.now())));
const callEvents = async (userId = ADA) => (await t.owner<{ n: number }[]>`select count(*)::int as n from rate_events where bucket = ${`kyc:calls:${userId}`}`)[0]?.n;
const kycStatus = (userId = ADA) => t.uow.run((r) => r.compliance.kycStatus(userId));

async function setFlags(over: Partial<typeof FLAGS>, version = 2) {
  await config("feature_flags", version, { ...FLAGS, ...over });
}

/** Stores and claims verified numbers for a user, as a past verification left them. */
async function holds(userId: string, ids: { nin?: string; bvn?: string }) {
  await t.uow.run(async (r) => {
    for (const [kind, number] of Object.entries(ids) as Array<["nin" | "bvn", string]>) {
      expect(await r.compliance.claimVerifiedId(kind, number, userId, NOW)).toBe("claimed");
      expect(await r.compliance.setIdNumber(userId, kind, number, NOW)).toBe("stored");
    }
  });
}

async function tryPair(): Promise<{ nin: string; bvn: string }> {
  const [nin, bvn] = await checks();
  if (!nin || !bvn) throw new Error("no pair");
  return { nin: nin.id, bvn: bvn.id };
}

describe("verifyTier2", () => {
  it("recovery tries on the person's bank account never use up their Tier 2 tries", async () => {
    // As recovery writes them: unpaired, purpose recovery, the user set because the account resolved to Ada.
    await t.uow.run(async (r) => {
      for (const [i, kind] of (["bvn", "nin", "bvn"] as const).entries()) {
        await r.compliance.insertCheck({ id: newId(), userId: ADA, purpose: "recovery", kind, number: `2234567891${i}`, providerRef: null, status: "mismatch", createdAt: NOW, decidedAt: NOW, pairCheckId: null, confirmVerdict: null });
      }
    });
    expect(await verifyTier2(deps(), ADA, IDS)).toEqual({ kind: "ok", value: { tier: 2 } });
  });

  it("a NIN and BVN of the same person raise the tier and send identity_verified", async () => {
    const r = await verifyTier2(deps(), ADA, IDS);
    expect(r).toEqual({ kind: "ok", value: { tier: 2 } });
    expect(await tierOf(ADA)).toBe(2);
    expect(await verifiedIds()).toEqual([
      { kind: "bvn", user_id: ADA },
      { kind: "nin", user_id: ADA },
    ]);
    const [nin, bvn] = await checks();
    expect(nin).toMatchObject({ status: "matched", kind: "nin", purpose: "tier2", pair_check_id: null, confirm_verdict: null });
    expect(bvn).toMatchObject({ status: "matched", kind: "bvn", purpose: "tier2", pair_check_id: nin?.id, confirm_verdict: "match" });
    expect(await t.uow.run((r) => r.compliance.idNumberMatches(ADA, "bvn", BVN))).toBe("match");
    expect(await t.uow.run((r) => r.compliance.idNumberMatches(ADA, "nin", NIN))).toBe("match");
    expect(calls).toEqual({ lookup: 1, confirm: 1, screen: 1 });
    const sent = await outbox();
    expect(sent).toEqual([
      {
        topic: NOTIFY_COMPLIANCE,
        key: `identity_verified:${nin?.id}`,
        payload: { template: "identity_verified", userId: ADA, checkId: nin?.id, kind: "nin_bvn", tier: 2, verifiedAt: NOW.toISOString() },
      },
    ]);
    expect(JSON.stringify(sent)).not.toContain(BVN);
    expect(JSON.stringify(sent)).not.toContain(NIN);
  });

  it("with tier2RequiresBvn off a NIN alone raises the tier", async () => {
    await setFlags({ tier2RequiresBvn: false });
    expect(await verifyTier2(deps(), ADA, { nin: NIN, bvn: null })).toEqual({ kind: "ok", value: { tier: 2 } });
    expect(await tierOf(ADA)).toBe(2);
    expect(await verifiedIds()).toEqual([{ kind: "nin", user_id: ADA }]);
    expect(calls.confirm).toBe(0);
    expect((await checks()).map((c) => [c.kind, c.status])).toEqual([["nin", "matched"]]);
    expect((await outbox()).map((m) => m.payload["kind"])).toEqual(["nin"]);
  });

  it("with tier2RequiresBvn on a missing BVN is VALIDATION and nothing is called", async () => {
    const r = await verifyTier2(deps(), ADA, { nin: NIN, bvn: null });
    expect(codeOf(r)).toBe("VALIDATION");
    expect(messageOf(r)).toBe(`A BVN is 11 digits. Check it and try again. ${SAFE}`);
    expect(detailOf(r)).toEqual({ kind: "bvn" });
    expect(callCount()).toBe(0);
    expect(await checks()).toEqual([]);
    expect(await callEvents()).toBe(0);
  });

  it("a mismatched name is ID_MISMATCH and the tier stays 1", async () => {
    await kyc.setIdentity("nin", NIN, { first: "Chidi", middle: null, last: "Okafor" });
    const r = await verifyTier2(deps(), ADA, IDS);
    expect(codeOf(r)).toBe("ID_MISMATCH");
    expect(messageOf(r)).toBe(`The name on that NIN doesn't match the name on your bank account, so we couldn't verify it. ${SAFE}`);
    expect(detailOf(r)).toEqual({ kind: "nin" });
    expect(calls.confirm).toBe(0);
    expect(await tierOf(ADA)).toBe(1);
    expect(await verifiedIds()).toEqual([]);
    expect((await checks()).map((c) => [c.kind, c.status])).toEqual([["nin", "mismatch"]]);
    expect(await outbox()).toEqual([]);
  });

  it("an unverified bank account's name never matches", async () => {
    await t.owner`update bank_accounts set verified = false where user_id = ${ADA}`;
    expect(codeOf(await verifyTier2(deps(), ADA, IDS))).toBe("ID_MISMATCH");
    expect(await tierOf(ADA)).toBe(1);
  });

  it("a BVN of another person is ID_MISMATCH", async () => {
    await kyc.setIdentity("bvn", BVN, OTHER, OTHER_DOB);
    const r = await verifyTier2(deps(), ADA, IDS);
    expect(codeOf(r)).toBe("ID_MISMATCH");
    expect(detailOf(r)).toEqual({ kind: "bvn" });
    expect(messageOf(r)).toBe(
      "That BVN doesn't belong to the person on that NIN, so we couldn't verify it. If your BVN and NIN records differ, email support@settleme.cash. Your balance and limits are unchanged.",
    );
    expect((await checks()).map((c) => [c.kind, c.status, c.confirm_verdict])).toEqual([
      ["nin", "mismatch", null],
      ["bvn", "mismatch", "no_match"],
    ]);
    expect(await tierOf(ADA)).toBe(1);
    expect(await tries()).toBe(1);
    expect(calls.screen).toBe(0);
    expect(await allCases()).toEqual([]);
    expect(await verifiedIds()).toEqual([]);
  });

  it("an unknown NIN is ID_NOT_FOUND and spends an attempt", async () => {
    const r = await verifyTier2(deps(), ADA, { nin: "33345678902", bvn: BVN });
    expect(codeOf(r)).toBe("ID_NOT_FOUND");
    expect(detailOf(r)).toEqual({ kind: "nin" });
    expect(calls.confirm).toBe(0);
    expect((await checks()).map((c) => [c.kind, c.status])).toEqual([["nin", "not_found"]]);
    expect(await tries()).toBe(1);
    expect(await tierOf(ADA)).toBe(1);
  });

  it("an unknown BVN is ID_NOT_FOUND and counts as one try", async () => {
    const r = await verifyTier2(deps(), ADA, { nin: NIN, bvn: "33345678901" });
    expect(codeOf(r)).toBe("ID_NOT_FOUND");
    expect(messageOf(r)).toBe(`We couldn't find that BVN. Check the number and try again. ${SAFE}`);
    expect(detailOf(r)).toEqual({ kind: "bvn" });
    expect((await checks()).map((c) => [c.kind, c.status])).toEqual([
      ["nin", "mismatch"],
      ["bvn", "not_found"],
    ]);
    expect(await tries()).toBe(1);
    expect(calls.screen).toBe(0);
    expect(await allCases()).toEqual([]);
    expect(await tierOf(ADA)).toBe(1);
  });

  it("a final BVN answer stays counted while screening is down", async () => {
    const down: ScreeningProvider = { ...screening, screenPerson: async () => unknown("screening down") };
    await kyc.setIdentity("bvn", BVN, OTHER, OTHER_DOB);
    expect(codeOf(await verifyTier2(deps({ screening: down }), ADA, IDS))).toBe("ID_MISMATCH");
    later();
    expect(codeOf(await verifyTier2(deps({ screening: down }), ADA, { nin: NIN, bvn: "33345678901" }))).toBe("ID_NOT_FOUND");
    expect(await tries()).toBe(2);
    expect(await allCases()).toEqual([]);
  });

  it("an unknown lookup spends no attempt", async () => {
    // The fake answers unknown for a number ending 99.
    const r = await verifyTier2(deps(), ADA, { nin: "12345678999", bvn: BVN });
    expect(codeOf(r)).toBe("VERIFICATION_UNAVAILABLE");
    expect(await tries()).toBe(0);
    expect(await checks()).toEqual([]);
    // The try's two paid calls were spent first, and stay spent.
    expect(await callEvents()).toBe(2);
    later();
    expect(codeOf(await verifyTier2(deps(), ADA, IDS))).toBe("ok");
    expect(await callEvents()).toBe(4);
  });

  it("an unknown BVN confirmation spends no try but spends two calls", async () => {
    const r = await verifyTier2(deps(), ADA, { nin: NIN, bvn: "22345678999" });
    expect(codeOf(r)).toBe("VERIFICATION_UNAVAILABLE");
    expect(detailOf(r)).toEqual({ kind: "bvn" });
    expect(await tries()).toBe(0);
    expect(await checks()).toEqual([]);
    expect(await callEvents()).toBe(2);
  });

  it("a BVN confirmation refused for any reason but NOT_FOUND is unavailable, and counts nothing but its calls", async () => {
    // Our side failed (a bad key, a quota, a malformed request), not the number.
    await kyc.setConfirmRefusal(BVN, "UNAUTHORIZED");
    const r = await verifyTier2(deps(), ADA, IDS);
    expect(codeOf(r)).toBe("VERIFICATION_UNAVAILABLE");
    expect(detailOf(r)).toEqual({ kind: "bvn" });
    expect(await checks()).toEqual([]);
    expect(await tries()).toBe(0);
    expect(calls.screen).toBe(0);
    expect(await callEvents()).toBe(2);
    expect(await allCases()).toEqual([]);
  });

  it("an unknown NIN lookup names the NIN", async () => {
    const r = await verifyTier2(deps(), ADA, { nin: "12345678999", bvn: BVN });
    expect(codeOf(r)).toBe("VERIFICATION_UNAVAILABLE");
    expect(detailOf(r)).toEqual({ kind: "nin" });
    expect(calls.confirm).toBe(0);
  });

  it("repeated unknown confirmations stop at the daily call cap", async () => {
    for (let i = 0; i < 5; i++) {
      if (i > 0) later();
      expect(codeOf(await verifyTier2(deps(), ADA, { nin: NIN, bvn: "22345678999" }))).toBe("VERIFICATION_UNAVAILABLE");
    }
    expect(await callEvents()).toBe(10);
    const before = callCount();
    later();
    const r = await verifyTier2(deps(), ADA, IDS);
    expect(codeOf(r)).toBe("RATE_LIMITED");
    expect(messageOf(r)).toBe(CALLS_USED);
    expect(callCount()).toBe(before);
  });

  it("the call budget refusal has its own copy", async () => {
    for (let i = 0; i < 9; i++) await t.owner`insert into rate_events (bucket, at) values (${`kyc:calls:${ADA}`}, ${NOW})`;
    const r = await verifyTier2(deps(), ADA, IDS);
    expect(codeOf(r)).toBe("RATE_LIMITED");
    expect(messageOf(r)).toBe(CALLS_USED);
    expect(callCount()).toBe(0);
    expect(await tries()).toBe(0);
    // The first of the try's two events was spent before the second was refused: an event spent stays spent.
    expect(await callEvents()).toBe(10);
  });

  it("the call budget is a rolling 24 hours, not a Lagos day", async () => {
    for (let i = 0; i < 10; i++) await t.owner`insert into rate_events (bucket, at) values (${`kyc:calls:${ADA}`}, ${NOW})`;
    // 23:01 UTC is past midnight in Lagos, but under 24 hours since the calls.
    clock.advance(13 * 3_600_000 + 60_000);
    const r = await verifyTier2(deps(), ADA, IDS);
    expect(codeOf(r)).toBe("RATE_LIMITED");
    expect(messageOf(r)).toBe(CALLS_USED);
    expect(callCount()).toBe(0);
    // Past 24 hours since the calls, a try goes through.
    clock.advance(86_400_000 + 1_000 - (13 * 3_600_000 + 60_000));
    expect(await verifyTier2(deps(), ADA, IDS)).toEqual({ kind: "ok", value: { tier: 2 } });
  });

  it("an unknown screen spends no attempt and raises nothing", async () => {
    await screening.setUnrecognisedPersonResult("Okafor");
    const r = await verifyTier2(deps(), ADA, IDS);
    expect(codeOf(r)).toBe("VERIFICATION_UNAVAILABLE");
    expect(detailOf(r)).toBeUndefined();
    expect(await checks()).toEqual([]);
    expect(await verifiedIds()).toEqual([]);
    expect(await tierOf(ADA)).toBe(1);
  });

  it("screening review holds the tier and records nothing", async () => {
    await screening.flagPerson("Okafor", "review");
    const r = await verifyTier2(deps(), ADA, IDS);
    expect(r).toEqual({ kind: "ok", value: { review: true } });
    expect(await verifiedIds()).toEqual([]);
    expect(await tierOf(ADA)).toBe(1);
    expect(await kycStatus()).toEqual({ hasBvn: false, hasNin: false, hasAddress: false });
    const [nin, bvn] = await checks();
    expect(nin).toMatchObject({ status: "screen_review", kind: "nin" });
    expect(bvn).toMatchObject({ status: "screen_review", kind: "bvn", pair_check_id: nin?.id, confirm_verdict: "match" });
    expect((await openCases()).map(({ kind, subject_id }) => ({ kind, subject_id }))).toEqual([{ kind: "person_screen", subject_id: nin?.id }]);
    expect((await outbox()).map((m) => m.payload)).toEqual([{ template: "verification_review", userId: ADA, checkId: nin?.id }]);

    const before = { ...calls };
    later();
    expect(codeOf(await verifyTier2(deps(), ADA, IDS))).toBe("VERIFICATION_IN_REVIEW");
    expect(calls.lookup).toBe(before.lookup);
    expect(calls.confirm).toBe(before.confirm);
    expect(await checks()).toHaveLength(2);
  });

  it("a blocked screen is held for review the same way", async () => {
    await screening.flagPerson("Okafor", "blocked");
    expect(await verifyTier2(deps(), ADA, IDS)).toEqual({ kind: "ok", value: { review: true } });
    expect(await tierOf(ADA)).toBe(1);
    expect((await openCases()).map((c) => c.kind)).toEqual(["person_screen"]);
  });

  it("a BVN that only partly matches opens an id_review case and holds the tier", async () => {
    await kyc.setIdentity("bvn", BVN, { ...ADA_NAME, first: "Adaeze" });
    expect(await verifyTier2(deps(), ADA, IDS)).toEqual({ kind: "ok", value: { review: true } });
    const [nin, bvn] = await checks();
    expect(nin).toMatchObject({ status: "review", kind: "nin" });
    expect(bvn).toMatchObject({ status: "review", kind: "bvn", pair_check_id: nin?.id, confirm_verdict: "partial" });
    expect((await openCases()).map(({ kind, subject_id }) => ({ kind, subject_id }))).toEqual([{ kind: "id_review", subject_id: nin?.id }]);
    expect((await outbox()).map((m) => m.payload)).toEqual([{ template: "verification_review", userId: ADA, checkId: nin?.id }]);
    expect(await verifiedIds()).toEqual([]);
    expect(await tierOf(ADA)).toBe(1);

    const before = { ...calls };
    later();
    expect(codeOf(await verifyTier2(deps(), ADA, IDS))).toBe("VERIFICATION_IN_REVIEW");
    expect(calls.lookup).toBe(before.lookup);
    expect(calls.confirm).toBe(before.confirm);
  });

  it("a BVN match below bvnMinConfidence is held for review", async () => {
    await kyc.setConfirmation(BVN, { firstName: { match: true, confidence: 85 }, lastName: { match: true, confidence: 85 }, dob: { match: true, confidence: null } });
    expect(await verifyTier2(deps(), ADA, IDS)).toEqual({ kind: "ok", value: { review: true } });
    expect((await checks()).map((c) => c.confirm_verdict)).toEqual([null, "partial"]);
    expect((await openCases()).map((c) => c.kind)).toEqual(["id_review"]);
    expect(await tierOf(ADA)).toBe(1);
  });

  it("a BVN whose surname alone differs is held for an id_review", async () => {
    await kyc.setIdentity("bvn", BVN, { ...ADA_NAME, last: "Okeke" });
    expect(await verifyTier2(deps(), ADA, IDS)).toEqual({ kind: "ok", value: { review: true } });
    expect((await checks()).map((c) => c.confirm_verdict)).toEqual([null, "partial"]);
    expect((await openCases()).map((c) => c.kind)).toEqual(["id_review"]);
    expect(await tierOf(ADA)).toBe(1);
    later();
    expect(codeOf(await verifyTier2(deps(), ADA, IDS))).toBe("VERIFICATION_IN_REVIEW");
  });

  it("bvnMinConfidence is read from config", async () => {
    await config("risk_settings", 2, { ...RISK, bvnMinConfidence: 80 });
    await kyc.setConfirmation(BVN, { firstName: { match: true, confidence: 85 }, lastName: { match: true, confidence: 85 }, dob: { match: true, confidence: null } });
    expect(await verifyTier2(deps(), ADA, IDS)).toEqual({ kind: "ok", value: { tier: 2 } });
    expect((await checks()).map((c) => c.confirm_verdict)).toEqual([null, "match"]);
  });

  it("a partial BVN with a screen hit opens both cases", async () => {
    await kyc.setIdentity("bvn", BVN, { ...ADA_NAME, first: "Adaeze" });
    await screening.flagPerson("Okafor", "review");
    expect(await verifyTier2(deps(), ADA, IDS)).toEqual({ kind: "ok", value: { review: true } });
    const [nin, bvn] = await checks();
    expect([nin?.status, bvn?.status]).toEqual(["screen_review", "screen_review"]);
    expect(bvn?.confirm_verdict).toBe("partial");
    expect((await openCases()).map(({ kind, subject_id }) => ({ kind, subject_id }))).toEqual([
      { kind: "id_review", subject_id: nin?.id },
      { kind: "person_screen", subject_id: nin?.id },
    ]);
    expect(await outbox()).toHaveLength(1);
  });

  it("a partial BVN with a screen hit cannot be applied by approving the screen case alone", async () => {
    await kyc.setIdentity("bvn", BVN, { ...ADA_NAME, first: "Adaeze" });
    await screening.flagPerson("Okafor", "review");
    await verifyTier2(deps(), ADA, IDS);
    const { nin } = await tryPair();
    const screenCase = (await openCases()).find((c) => c.kind === "person_screen");
    if (!screenCase) throw new Error("no case");
    // What `case:close` does: close the case, nothing more.
    expect(await t.uow.run((r) => r.compliance.closeCase(screenCase.id, "ops-cli:tester", "cleared", NOW))).toBe(true);
    expect(await tierOf(ADA)).toBe(1);
    expect(await verifiedIds()).toEqual([]);
    expect((await openCases()).map((c) => c.kind)).toEqual(["id_review"]);

    expect(await settleCheck({ uow: t.uow, clock, log: silent }, nin, "approve", { actor: "ops-cli:tester", note: "same person" })).toEqual({ kind: "ok", value: { status: "matched" } });
    expect(await openCases()).toEqual([]);
    expect(await tierOf(ADA)).toBe(2);
  });

  it("a slow try still blocks a parallel try", async () => {
    let entered!: () => void;
    const inside = new Promise<void>((res) => (entered = res));
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    const slow: ScreeningProvider = {
      ...screening,
      screenPerson: async (i) => {
        entered();
        await held;
        return screening.screenPerson(i);
      },
    };
    const first = verifyTier2(deps({ screening: slow }), ADA, IDS);
    await inside;
    // As if each of the try's three calls ran to its 10 s deadline, plus database time.
    clock.advance(31_000);
    const before = callCount();
    const r = await verifyTier2(deps(), ADA, IDS);
    expect(codeOf(r)).toBe("RATE_LIMITED");
    expect(messageOf(r)).toBe(WAIT);
    expect(callCount()).toBe(before);
    release();
    expect(await first).toEqual({ kind: "ok", value: { tier: 2 } });
  });

  it("the daily limit copy names no number", async () => {
    await t.uow.run(async (r) => {
      for (let i = 0; i < 3; i++) {
        await r.compliance.insertCheck({ id: newId(), userId: ADA, purpose: "tier2", kind: "nin", number: NIN, providerRef: null, status: "mismatch", createdAt: NOW, decidedAt: NOW, pairCheckId: null, confirmVerdict: null });
      }
    });
    const r = await verifyTier2(deps(), ADA, IDS);
    expect(codeOf(r)).toBe("RATE_LIMITED");
    expect(messageOf(r)).toBe(DAILY);
    expect(messageOf(r)).not.toMatch(/\d/);
  });

  it("an open document review also answers VERIFICATION_IN_REVIEW with no lookup", async () => {
    await t.uow.run((r) => r.compliance.openCase({ id: newId(), userId: ADA, kind: "document_review", subjectId: newId(), openedAt: NOW }));
    expect(codeOf(await verifyTier2(deps(), ADA, IDS))).toBe("VERIFICATION_IN_REVIEW");
    expect(callCount()).toBe(0);
  });

  it("IN_REVIEW_CASES holds the three review kinds", () => {
    expect([...IN_REVIEW_CASES].sort()).toEqual(["document_review", "id_review", "person_screen"]);
  });

  for (const taken of ["nin", "bvn"] as const) {
    it(`a NIN or BVN verified on another account is ID_IN_USE and neither is claimed (${taken} taken)`, async () => {
      await holds(BOB, { [taken]: IDS[taken] });
      const r = await verifyTier2(deps(), ADA, IDS);
      expect(codeOf(r)).toBe("ID_IN_USE");
      expect(detailOf(r)).toEqual({ kind: taken });
      expect(messageOf(r)).not.toContain(IDS[taken]);
      expect(await tierOf(ADA)).toBe(1);
      expect(await verifiedIds()).toEqual([{ kind: taken, user_id: BOB }]);
      expect((await checks()).map((c) => c.status)).toEqual(["mismatch", "mismatch"]);
      expect(await kycStatus()).toEqual({ hasBvn: false, hasNin: false, hasAddress: false });
      expect(await outbox()).toEqual([]);
    });
  }

  it("applyTier2 on a screen_review check raises the tier once", async () => {
    await screening.flagPerson("Okafor", "review");
    await verifyTier2(deps(), ADA, IDS);
    const { nin } = await tryPair();
    expect(await applyTier2(deps(), nin)).toEqual({ kind: "ok", value: { tier: 2 } });
    expect(await applyTier2(deps(), nin)).toEqual({ kind: "ok", value: { tier: 2 } });
    expect(await verifiedIds()).toEqual([
      { kind: "bvn", user_id: ADA },
      { kind: "nin", user_id: ADA },
    ]);
    expect(await tierOf(ADA)).toBe(2);
    expect((await checks()).map((c) => c.status)).toEqual(["matched", "matched"]);
    expect((await outbox()).map((m) => m.payload["template"])).toEqual(["verification_review", "identity_verified"]);
  });

  it("applyTier2 on an id_review pair claims both numbers once", async () => {
    await kyc.setIdentity("bvn", BVN, { ...ADA_NAME, first: "Adaeze" });
    await verifyTier2(deps(), ADA, IDS);
    const { nin, bvn } = await tryPair();
    expect(await applyTier2(deps(), bvn)).toEqual({ kind: "ok", value: { tier: 2 } });
    expect(await applyTier2(deps(), nin)).toEqual({ kind: "ok", value: { tier: 2 } });
    expect(await verifiedIds()).toEqual([
      { kind: "bvn", user_id: ADA },
      { kind: "nin", user_id: ADA },
    ]);
    expect((await checks()).map((c) => c.status)).toEqual(["matched", "matched"]);
    const verified = (await outbox()).filter((m) => m.payload["template"] === "identity_verified");
    expect(verified.map((m) => [m.key, m.payload["kind"]])).toEqual([[`identity_verified:${nin}`, "nin_bvn"]]);
  });

  it("applyTier2 refuses ID_IN_USE once the number was verified elsewhere, and the check is a mismatch", async () => {
    await screening.flagPerson("Okafor", "review");
    await verifyTier2(deps(), ADA, IDS);
    const { nin } = await tryPair();
    await holds(BOB, { bvn: BVN });
    const r = await applyTier2(deps(), nin);
    expect(codeOf(r)).toBe("ID_IN_USE");
    expect(detailOf(r)).toEqual({ kind: "bvn" });
    expect((await checks()).map((c) => c.status)).toEqual(["mismatch", "mismatch"]);
    expect(await verifiedIds()).toEqual([{ kind: "bvn", user_id: BOB }]);
    expect(await tierOf(ADA)).toBe(1);
    expect(codeOf(await applyTier2(deps(), nin))).toBe("CONFLICT");
  });

  it("applyTier2 on an unknown or non-ID check is NOT_FOUND", async () => {
    expect(codeOf(await applyTier2(deps(), newId()))).toBe("NOT_FOUND");
    expect(codeOf(await applyTier2(deps(), "not-a-uuid"))).toBe("NOT_FOUND");
    const doc = newId();
    await t.uow.run((r) =>
      r.compliance.insertCheck({ id: doc, userId: ADA, purpose: "tier3", kind: "document", number: null, providerRef: null, status: "pending", createdAt: NOW, decidedAt: null, pairCheckId: null, confirmVerdict: null }),
    );
    expect(codeOf(await applyTier2(deps(), doc))).toBe("NOT_FOUND");
  });

  it("a fourth Tier 2 try in one Lagos day is RATE_LIMITED", async () => {
    await kyc.setIdentity("bvn", BVN, OTHER, OTHER_DOB);
    for (let i = 0; i < 3; i++) {
      if (i > 0) later();
      expect(codeOf(await verifyTier2(deps(), ADA, IDS))).toBe("ID_MISMATCH");
    }
    const rows = await checks();
    expect(rows).toHaveLength(6);
    expect(rows.filter((c) => c.kind === "nin")).toHaveLength(3);
    expect(calls.lookup).toBe(3);
    later();
    const r = await verifyTier2(deps(), ADA, IDS);
    expect(codeOf(r)).toBe("RATE_LIMITED");
    expect(messageOf(r)).toBe(DAILY);
    expect(calls.lookup).toBe(3);
    // The cap is per Lagos day: 23:00 UTC is midnight in Lagos.
    clock.advance(13 * 3_600_000);
    await kyc.setIdentity("bvn", BVN, ADA_NAME);
    expect(codeOf(await verifyTier2(deps(), ADA, IDS))).toBe("ok");
  });

  it("a BVN row never counts as a try", async () => {
    expect(codeOf(await verifyTier2(deps(), ADA, IDS))).toBe("ok");
    expect(await checks()).toHaveLength(2);
    expect(await tries()).toBe(1);
  });

  it("document checks do not count toward the try cap", async () => {
    await t.uow.run(async (r) => {
      for (let i = 0; i < 3; i++) {
        await r.compliance.insertCheck({ id: newId(), userId: ADA, purpose: "tier3", kind: "document", number: null, providerRef: null, status: "rejected", createdAt: NOW, decidedAt: NOW, pairCheckId: null, confirmVerdict: null });
      }
    });
    expect(codeOf(await verifyTier2(deps(), ADA, IDS))).toBe("ok");
  });

  it("a user released by id:release and verified again lands at Tier 2, not on an old document's Tier 3", async () => {
    await t.owner`update users set tier = 3 where id = ${ADA}`;
    await holds(ADA, IDS);
    await t.uow.run(async (r) => {
      await r.compliance.setAddress(ADA, ADDRESS, NOW);
      await r.compliance.insertCheck({ id: newId(), userId: ADA, purpose: "tier3", kind: "document", number: null, providerRef: "doc_old", status: "approved", createdAt: NOW, decidedAt: NOW, pairCheckId: null, confirmVerdict: null });
    });
    // What `ops id:release` does (as the owner): the numbers go, the address is written back, Tier 1.
    await t.owner`delete from verified_ids where user_id = ${ADA}`;
    await t.owner`delete from users_kyc where user_id = ${ADA}`;
    await t.uow.run((r) => r.compliance.setAddress(ADA, ADDRESS, NOW));
    await t.owner`update users set tier = 1 where id = ${ADA}`;

    expect(await verifyTier2(deps(), ADA, IDS)).toEqual({ kind: "ok", value: { tier: 2 } });
    expect(await tierOf(ADA)).toBe(2);
    expect((await outbox()).map((m) => [m.payload["kind"], m.payload["tier"]])).toEqual([["nin_bvn", 2]]);
  });

  it("two users claiming one BVN at once: one is verified, the other is ID_IN_USE and claims nothing", async () => {
    const NIN_B = "12345678903";
    await kyc.setIdentity("nin", NIN_B, ADA_NAME);
    const [a, b] = await Promise.all([verifyTier2(deps(), ADA, IDS), verifyTier2(deps(), BOB, { nin: NIN_B, bvn: BVN })]);
    const results = [a, b];
    expect(results.map(codeOf).sort()).toEqual(["ID_IN_USE", "ok"]);
    const loser = results.find((x) => x.kind === "rejected");
    expect(detailOf(loser ?? a)).toEqual({ kind: "bvn" });
    const rows = await verifiedIds();
    expect(rows.filter((x) => x.kind === "bvn")).toHaveLength(1);
    const winner = rows.find((x) => x.kind === "bvn")?.user_id;
    const loserId = winner === ADA ? BOB : ADA;
    expect(rows.filter((x) => x.user_id === loserId)).toEqual([]);
    expect(await kycStatus(loserId)).toEqual({ hasBvn: false, hasNin: false, hasAddress: false });
    expect(await tierOf(loserId)).toBe(1);
  });

  it("a tier 2 user with only a BVN adds a NIN and keeps tier 2", async () => {
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    await holds(ADA, { bvn: BVN });
    expect(await verifyTier2(deps(), ADA, IDS)).toEqual({ kind: "ok", value: { tier: 2 } });
    expect(await verifiedIds()).toEqual([
      { kind: "bvn", user_id: ADA },
      { kind: "nin", user_id: ADA },
    ]);
    expect(await outbox()).toEqual([]);
  });

  it("a tier 2 user's held number must be the one given", async () => {
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    await holds(ADA, { bvn: BVN });
    const r = await verifyTier2(deps(), ADA, { nin: NIN, bvn: "22345678911" });
    expect(codeOf(r)).toBe("ID_MISMATCH");
    expect(detailOf(r)).toEqual({ kind: "bvn", reason: "held" });
    expect(messageOf(r)).toBe("That isn't the BVN already on your account. Your balance and limits are unchanged.");
    expect(callCount()).toBe(0);
    expect(await callEvents()).toBe(0);
    expect(await tries()).toBe(1);
    expect((await checks()).map((c) => [c.kind, c.status])).toEqual([["nin", "mismatch"]]);
  });

  it("guesses at a held number stop at the daily cap", async () => {
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    await holds(ADA, { bvn: BVN });
    let matches = 0;
    const spied: UnitOfWork = {
      run: (fn) =>
        t.uow.run((r) =>
          fn({
            ...r,
            compliance: {
              ...r.compliance,
              idNumberMatches: (...a) => {
                matches += 1;
                return r.compliance.idNumberMatches(...a);
              },
            },
          }),
        ),
    };
    for (const [i, guess] of ["22345678911", "22345678912", "22345678913"].entries()) {
      if (i > 0) later();
      const r = await verifyTier2(deps({ uow: spied }), ADA, { nin: NIN, bvn: guess });
      expect(detailOf(r)).toEqual({ kind: "bvn", reason: "held" });
    }
    const before = matches;
    later();
    const r = await verifyTier2(deps({ uow: spied }), ADA, { nin: NIN, bvn: "22345678914" });
    expect(codeOf(r)).toBe("RATE_LIMITED");
    expect(messageOf(r)).toBe(DAILY);
    expect(matches).toBe(before);
    expect(callCount()).toBe(0);
  });

  it("a held-number guess waits for the in-flight guard", async () => {
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    await holds(ADA, { bvn: BVN });
    await t.owner`insert into rate_events (bucket, at) values (${`kyc:lookup:${ADA}`}, ${NOW})`;
    const r = await verifyTier2(deps(), ADA, { nin: NIN, bvn: "22345678911" });
    expect(codeOf(r)).toBe("RATE_LIMITED");
    expect(messageOf(r)).toBe(WAIT);
    expect(await checks()).toEqual([]);
  });

  it("with the flag off a held BVN is left alone when no BVN is given", async () => {
    await setFlags({ tier2RequiresBvn: false });
    await holds(ADA, { bvn: BVN });
    expect(await verifyTier2(deps(), ADA, { nin: NIN, bvn: null })).toEqual({ kind: "ok", value: { tier: 2 } });
    expect(await verifiedIds()).toEqual([
      { kind: "bvn", user_id: ADA },
      { kind: "nin", user_id: ADA },
    ]);
    expect(await t.uow.run((r) => r.compliance.idNumberMatches(ADA, "bvn", BVN))).toBe("match");
    expect(calls.confirm).toBe(0);
  });

  it("a tier 3 user verifying again gets ok with tier 3", async () => {
    await t.owner`update users set tier = 3 where id = ${ADA}`;
    await holds(ADA, IDS);
    expect(await verifyTier2(deps(), ADA, IDS)).toEqual({ kind: "ok", value: { tier: 3 } });
    expect(callCount()).toBe(0);
    expect(await checks()).toEqual([]);
  });

  it("a tier 3 user verifying again gets ok with tier 3 (flag off, a NIN only)", async () => {
    await setFlags({ tier2RequiresBvn: false });
    await t.owner`update users set tier = 3 where id = ${ADA}`;
    await holds(ADA, { nin: NIN });
    expect(await verifyTier2(deps(), ADA, { nin: NIN, bvn: null })).toEqual({ kind: "ok", value: { tier: 3 } });
    expect(callCount()).toBe(0);
    expect(await checks()).toEqual([]);
  });

  it("a tier 3 user missing the BVN with the flag on verifies it and stays tier 3", async () => {
    await t.owner`update users set tier = 3 where id = ${ADA}`;
    await holds(ADA, { nin: NIN });
    expect(await verifyTier2(deps(), ADA, IDS)).toEqual({ kind: "ok", value: { tier: 3 } });
    expect(calls.lookup).toBe(1);
    expect(calls.confirm).toBe(1);
    expect(await verifiedIds()).toEqual([
      { kind: "bvn", user_id: ADA },
      { kind: "nin", user_id: ADA },
    ]);
    expect(await tierOf(ADA)).toBe(3);
    expect(await outbox()).toEqual([]);
  });

  it("turning tier2RequiresBvn on lowers no one", async () => {
    await setFlags({ tier2RequiresBvn: false });
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    await holds(ADA, { nin: NIN });
    await setFlags({ tier2RequiresBvn: true }, 3);
    // limitsView reads every config kind (resolveConfig), and this file seeds no fee schedule otherwise.
    await config("fee_schedule", 1, { cashoutFeeBps: 80 });
    expect((await t.uow.run((r) => r.accounts.getCashoutProfile(ADA)))?.tier).toBe(2);
    const view = await limitsView({ uow: t.uow, clock }, ADA);
    expect(view.kind === "ok" && view.value.tier).toBe(2);
    expect(missingTier2Ids(await kycStatus(), true)).toEqual(["bvn"]);
    // That the money flows still allow Tier 2 amounts is in limits.test.ts ("...still sends over Tier 1 limits").
  });

  it("adding the missing BVN after an approved document raises to tier 3", async () => {
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    await holds(ADA, { nin: NIN });
    await t.uow.run(async (r) => {
      await r.compliance.setAddress(ADA, ADDRESS, NOW);
      await r.compliance.insertCheck({ id: newId(), userId: ADA, purpose: "tier3", kind: "document", number: null, providerRef: "doc_1", status: "approved", createdAt: NOW, decidedAt: NOW, pairCheckId: null, confirmVerdict: null });
    });
    expect(await verifyTier2(deps(), ADA, IDS)).toEqual({ kind: "ok", value: { tier: 3 } });
    expect(await tierOf(ADA)).toBe(3);
    expect((await outbox()).map((m) => [m.payload["template"], m.payload["kind"], m.payload["tier"]])).toEqual([["identity_verified", "nin_bvn", 3]]);
  });

  it("no kyc vendor answers VERIFICATION_UNAVAILABLE before the guard", async () => {
    for (const [opts, kind] of [
      [{ confirmKinds: [] as Array<"bvn"> }, "bvn"],
      [{ idKinds: [] as Array<"bvn" | "nin"> }, "nin"],
    ] as const) {
      const none = createFakeKyc({ store: memoryStore(), ...opts });
      for (let i = 0; i < 2; i++) {
        const r = await verifyTier2(deps({ kyc: counted(none) }), ADA, IDS);
        expect(codeOf(r)).toBe("VERIFICATION_UNAVAILABLE");
        expect(detailOf(r)).toEqual({ kind });
        expect(messageOf(r)).toBe("We can't check this right now. Your balance is safe.");
      }
    }
    expect(callCount()).toBe(0);
    expect(await callEvents()).toBe(0);
    expect(await checks()).toEqual([]);
  });

  it("tier2Enabled off is TIER_OFF", async () => {
    await setFlags({ tier2Enabled: false });
    const r = await verifyTier2(deps(), ADA, IDS);
    expect(codeOf(r)).toBe("TIER_OFF");
    expect(messageOf(r)).toBe(`Verifying your NIN and BVN isn't available right now. ${SAFE}`);
    expect(callCount()).toBe(0);
    expect(await tierOf(ADA)).toBe(1);
  });

  it("a number that is not 11 digits is VALIDATION, with no lookup", async () => {
    for (const bad of ["2234567890", "223456789012", "2234567890a", " 22345678901", ""]) {
      const n = await verifyTier2(deps(), ADA, { nin: bad, bvn: BVN });
      expect([codeOf(n), detailOf(n)]).toEqual(["VALIDATION", { kind: "nin" }]);
      const b = await verifyTier2(deps(), ADA, { nin: NIN, bvn: bad });
      expect([codeOf(b), detailOf(b)]).toEqual(["VALIDATION", { kind: "bvn" }]);
    }
    const same = await verifyTier2(deps(), ADA, { nin: NIN, bvn: NIN });
    expect(codeOf(same)).toBe("VALIDATION");
    expect(messageOf(same)).toBe(`Your NIN and BVN are different numbers. Check them and try again. ${SAFE}`);
    expect(callCount()).toBe(0);
  });

  it("two approvals of one screen_review check at once raise the tier once", async () => {
    await screening.flagPerson("Okafor", "review");
    await verifyTier2(deps(), ADA, IDS);
    const { nin, bvn } = await tryPair();
    const [a, b] = await Promise.all([applyTier2(deps(), nin), applyTier2(deps(), bvn)]);
    expect([a, b]).toEqual([
      { kind: "ok", value: { tier: 2 } },
      { kind: "ok", value: { tier: 2 } },
    ]);
    expect(await verifiedIds()).toEqual([
      { kind: "bvn", user_id: ADA },
      { kind: "nin", user_id: ADA },
    ]);
    expect(await tierOf(ADA)).toBe(2);
    expect((await outbox()).map((m) => m.payload["template"])).toEqual(["verification_review", "identity_verified"]);
  });

  it("only one lookup is in flight per user: parallel tries past it are RATE_LIMITED with nothing written", async () => {
    await kyc.setIdentity("nin", NIN, { first: "Chidi", middle: null, last: "Okafor" });
    for (let i = 0; i < 2; i++) {
      if (i > 0) later();
      expect(codeOf(await verifyTier2(deps(), ADA, IDS))).toBe("ID_MISMATCH");
    }
    expect(calls.lookup).toBe(2);
    later();
    const results = await Promise.all(Array.from({ length: 5 }, () => verifyTier2(deps(), ADA, IDS)));
    expect(results.map(codeOf).sort()).toEqual(["ID_MISMATCH", "RATE_LIMITED", "RATE_LIMITED", "RATE_LIMITED", "RATE_LIMITED"]);
    expect(calls.lookup).toBe(3);
    expect(await checks()).toHaveLength(3);
    later();
    expect(messageOf(await verifyTier2(deps(), ADA, IDS))).toBe(DAILY);
    expect(calls.lookup).toBe(3);
  });

  it("two tries 61 s apart both reach the provider; inside 60 s the second waits", async () => {
    const unset = { nin: "33345678902", bvn: BVN };
    expect(codeOf(await verifyTier2(deps(), ADA, unset))).toBe("ID_NOT_FOUND");
    clock.advance(59_000);
    const r = await verifyTier2(deps(), ADA, unset);
    expect(codeOf(r)).toBe("RATE_LIMITED");
    // Only asks to wait: true whether the last try is still running or already failed.
    expect(messageOf(r)).toBe(WAIT);
    expect(calls.lookup).toBe(1);
    clock.advance(2_000);
    expect(codeOf(await verifyTier2(deps(), ADA, unset))).toBe("ID_NOT_FOUND");
    expect(calls.lookup).toBe(2);
  });

  it("a lookup refused for any reason counts toward the 3", async () => {
    const refusing: KycProvider = { ...kyc, lookupId: async () => rejected("INVALID_NUMBER", "nope") };
    for (let i = 0; i < 3; i++) {
      if (i > 0) later();
      expect(codeOf(await verifyTier2(deps({ kyc: counted(refusing) }), ADA, IDS))).toBe("ID_NOT_FOUND");
    }
    expect((await checks()).map((c) => c.status)).toEqual(["not_found", "not_found", "not_found"]);
    later();
    expect(messageOf(await verifyTier2(deps(), ADA, IDS))).toBe(DAILY);
    expect(calls.lookup).toBe(3);
  });

  it("a lookup or confirmation that throws is VERIFICATION_UNAVAILABLE and spends no try", async () => {
    const throwing: KycProvider = { ...kyc, lookupId: async () => Promise.reject(new Error("socket hang up")) };
    const n = await verifyTier2(deps({ kyc: throwing }), ADA, IDS);
    expect([codeOf(n), detailOf(n)]).toEqual(["VERIFICATION_UNAVAILABLE", { kind: "nin" }]);
    later();
    const confirmThrows: KycProvider = { ...kyc, confirmId: async () => Promise.reject(new Error("socket hang up")) };
    const b = await verifyTier2(deps({ kyc: confirmThrows }), ADA, IDS);
    expect([codeOf(b), detailOf(b)]).toEqual(["VERIFICATION_UNAVAILABLE", { kind: "bvn" }]);
    expect(await checks()).toEqual([]);
    expect(await tries()).toBe(0);
  });

  it("a user already holding a different verified BVN is ID_MISMATCH, and nothing changes", async () => {
    const OLD = "55545678901";
    expect(await t.uow.run((r) => r.compliance.claimVerifiedId("bvn", OLD, ADA, NOW))).toBe("claimed");
    const r = await verifyTier2(deps(), ADA, IDS);
    expect(codeOf(r)).toBe("ID_MISMATCH");
    expect(detailOf(r)).toEqual({ kind: "bvn", reason: "held" });
    expect(await t.owner`select user_id from verified_ids`).toEqual([{ user_id: ADA }]);
    expect(await t.uow.run((r) => r.compliance.idNumberMatches(ADA, "bvn", BVN))).not.toBe("match");
    expect((await checks()).map((c) => c.status)).toEqual(["mismatch", "mismatch"]);
    expect(await tierOf(ADA)).toBe(1);
    expect(await outbox()).toEqual([]);
  });

  it("a different BVN already stored is ID_MISMATCH before any call, and no verified_ids row", async () => {
    const OLD = "55545678901";
    expect(await t.uow.run((r) => r.compliance.setIdNumber(ADA, "bvn", OLD, NOW))).toBe("stored");
    const r = await verifyTier2(deps(), ADA, IDS);
    expect(codeOf(r)).toBe("ID_MISMATCH");
    expect(detailOf(r)).toEqual({ kind: "bvn", reason: "held" });
    expect(callCount()).toBe(0);
    expect(await verifiedIds()).toEqual([]);
    expect(await t.uow.run((r) => r.compliance.idNumberMatches(ADA, "bvn", BVN))).toBe("differs");
    expect((await checks()).map((c) => [c.kind, c.status])).toEqual([["nin", "mismatch"]]);
    expect(await tierOf(ADA)).toBe(1);
    expect(await outbox()).toEqual([]);
  });

  it("an applied check answers the real tier, and CONFLICT if the user is no longer above Tier 1", async () => {
    await screening.flagPerson("Okafor", "review");
    await verifyTier2(deps(), ADA, IDS);
    const { nin } = await tryPair();
    expect(codeOf(await applyTier2(deps(), nin))).toBe("ok");
    await t.owner`update users set tier = 3 where id = ${ADA}`;
    expect(await applyTier2(deps(), nin)).toEqual({ kind: "ok", value: { tier: 3 } });
    await t.owner`update users set tier = 1 where id = ${ADA}`;
    expect(codeOf(await applyTier2(deps(), nin))).toBe("CONFLICT");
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
    await verifyTier2(d, ADA, { nin: "33345678902", bvn: BVN }); // NIN not found
    later();
    await verifyTier2(d, ADA, { nin: "12345678999", bvn: BVN }); // NIN unknown
    later();
    await verifyTier2(d, ADA, { nin: NIN, bvn: "22345678999" }); // BVN unknown
    later();
    await kyc.setIdentity("bvn", "44445678901", OTHER, OTHER_DOB);
    await verifyTier2(d, ADA, { nin: NIN, bvn: "44445678901" }); // BVN of another person
    later();
    await screening.flagPerson("Okafor", "review");
    await verifyTier2(d, ADA, IDS); // review: opens a case (alerted)
    const held = (await checks()).find((c) => c.status === "screen_review" && c.kind === "nin");
    expect(codeOf(await applyTier2(d, held?.id ?? ""))).toBe("ok");
    // Bob: a lookup that throws with the numbers in its message, then numbers already in use.
    const throwing: KycProvider = { ...kyc, lookupId: async ({ number }) => Promise.reject(new Error(`adapter failed for ${number}`)) };
    await verifyTier2({ ...d, kyc: throwing }, BOB, { nin: "55545678902", bvn: "55545678901" });
    later();
    await screening.unflagPerson("Okafor");
    await verifyTier2(d, BOB, IDS);
    expect(lines.length).toBeGreaterThan(0);
    const text = JSON.stringify(lines);
    for (const n of [BVN, NIN, "33345678902", "12345678999", "22345678999", "44445678901", "55545678902", "55545678901", "Okafor", "OKAFOR", "Chioma", "Chidi", "Eze", OTHER_DOB]) {
      expect(text).not.toContain(n);
    }
  });
});
