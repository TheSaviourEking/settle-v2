import { createFakeKyc, createFakeScreening, FixedClock, memoryStore, type FakeKyc, type FakeScreening } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { newId, type Outcome } from "@settle/contracts";
import type { KycProvider, Logger, UnitOfWork } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { DOCUMENT_REVIEW_AFTER_MS, pollDocuments, settleCheck, type DocumentPollDeps } from "./documentPoll.js";
import { NOTIFY_COMPLIANCE } from "./notices.js";
import { completeRecovery } from "../recovery/complete.js";
import { applyTier2, verifyTier2 } from "./verifyId.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const NOW = new Date("2026-12-08T10:00:00Z");
const BVN = "22345678901";
const NIN = "12345678902";
const ADA_NAME = { first: "Ada", middle: "Chioma", last: "Okafor" };
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: true, tier2Enabled: true, tier3Enabled: true, recoveryEnabled: true, tier2RequiresBvn: true };
const ADDRESS = { line1: "12 Admiralty Way", city: "Lekki", state: "Lagos", country: "NG" as const };
const BY = { actor: "ops-cli:tester", note: "looked at it" };

let clock: FixedClock;
let kyc: FakeKyc;
let screening: FakeScreening;

async function config(kind: string, version: number, value: unknown) {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${t.owner.json(value as never)}, '1970-01-01', 'seed', 'test')`;
}

beforeEach(async () => {
  clock = new FixedClock(NOW);
  kyc = createFakeKyc({ store: memoryStore() });
  screening = createFakeScreening({ store: memoryStore() });
  await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada', 'ready', 2)`;
  await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA})`;
  await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "OKAFOR ADA CHIOMA", verified: true, now: NOW }));
  await config("limit_tiers", 1, LIMITS);
  await config("feature_flags", 1, FLAGS);
  await config("risk_settings", 1, RISK);
  // Ada holds Tier 2 with both IDs the flag asks for.
  await t.uow.run(async (r) => {
    for (const [kind, number] of [["nin", NIN], ["bvn", BVN]] as const) {
      await r.compliance.claimVerifiedId(kind, number, ADA, NOW);
      await r.compliance.setIdNumber(ADA, kind, number, NOW);
    }
  });
});

/**
 * Takes IDs away from Ada, as `id:release` would (without the freeze): numbers are set once, so her `users_kyc`
 * row goes and the IDs she keeps are stored again. Call it before anything stores her address.
 */
async function dropIds(kinds: Array<"nin" | "bvn">) {
  await t.owner`delete from users_kyc where user_id = ${ADA}`;
  await t.owner`delete from verified_ids where user_id = ${ADA} and kind in ${t.owner(kinds)}`;
  const kept = ([["nin", NIN], ["bvn", BVN]] as const).filter(([k]) => !kinds.includes(k));
  await t.uow.run(async (r) => {
    for (const [kind, number] of kept) await r.compliance.setIdNumber(ADA, kind, number, NOW);
  });
}

const logs: Array<{ event: string } & Record<string, unknown>> = [];
const log: Logger = {
  info: (event, fields) => void logs.push({ event, ...fields }),
  warn: (event, fields) => void logs.push({ event, ...fields }),
  error: (event, fields) => void logs.push({ event, ...fields }),
  child: () => log,
};
const deps = (over: Partial<DocumentPollDeps> = {}): DocumentPollDeps => ({ uow: t.uow, clock, kyc, screening, log, ...over });
const codeOf = (o: Outcome<unknown>) => (o.kind === "rejected" ? o.code : o.kind);

/** A pending Tier 3 document check, as `submitTier3` leaves it (address stored, fake provider ref). */
async function pendingDocument(o: { userId?: string | null; purpose?: "tier3" | "recovery"; createdAt?: Date } = {}): Promise<{ id: string; ref: string }> {
  const id = newId();
  const ref = `doc_${id}`;
  await kyc.submitDocument({ ref: id, front: new Uint8Array([0xff, 0xd8, 0xff]), selfie: new Uint8Array([0xff, 0xd8, 0xff]) });
  const userId = o.userId === undefined ? ADA : o.userId;
  await t.uow.run(async (r) => {
    if (userId && (o.purpose ?? "tier3") === "tier3") await r.compliance.setAddress(userId, ADDRESS, NOW);
    await r.compliance.insertCheck({ id, userId, purpose: o.purpose ?? "tier3", kind: "document", number: null, providerRef: ref, status: "pending", createdAt: o.createdAt ?? NOW, decidedAt: null, pairCheckId: null, confirmVerdict: null });
  });
  return { id, ref };
}

const tierOf = async () => (await t.owner<{ tier: number }[]>`select tier from users where id = ${ADA}`)[0]?.tier;
const statusOf = async (id: string) => (await t.owner<{ status: string }[]>`select status from identity_checks where id = ${id}`)[0]?.status;
const outbox = () => t.owner<{ key: string; payload: Record<string, unknown> }[]>`select key, payload from outbox where topic = ${NOTIFY_COMPLIANCE} order by created_at, id`;
const cases = () => t.owner<{ kind: string; subject_id: string; status: string; closed_by: string | null }[]>`
  select kind, subject_id, status, closed_by from compliance_cases where user_id = ${ADA} order by opened_at, id`;
const audits = () => t.owner<{ actor: string; action: string; subject_id: string; note: string | null }[]>`select actor, action, subject_id, note from ops_audit order by at, id`;

describe("pollDocuments", () => {
  it("an approved document raises to tier 3", async () => {
    const doc = await pendingDocument();
    await kyc.setDocumentResult(doc.ref, "approved", ADA_NAME);
    expect(await pollDocuments(deps())).toBe(true);
    expect(await statusOf(doc.id)).toBe("approved");
    expect(await tierOf()).toBe(3);
    expect(await outbox()).toEqual([
      { key: `identity_verified:${doc.id}`, payload: { template: "identity_verified", userId: ADA, checkId: doc.id, kind: "document", tier: 3, verifiedAt: NOW.toISOString() } },
    ]);
    // Final: a second pass changes nothing.
    expect(await pollDocuments(deps())).toBe(true);
    expect(await outbox()).toHaveLength(1);
  });

  it("an approved document leaves a user who lost Tier 2 meanwhile where they are", async () => {
    const doc = await pendingDocument();
    await t.owner`update users set tier = 1 where id = ${ADA}`;
    await kyc.setDocumentResult(doc.ref, "approved", ADA_NAME);
    expect(await pollDocuments(deps())).toBe(true);
    expect(await statusOf(doc.id)).toBe("approved");
    expect(await tierOf()).toBe(1);
    expect(await outbox()).toEqual([]);
  });

  it("a name mismatch on the document opens a review case", async () => {
    const doc = await pendingDocument();
    await kyc.setDocumentResult(doc.ref, "approved", { first: "Chidi", middle: null, last: "Eze" });
    expect(await pollDocuments(deps())).toBe(true);
    expect(await statusOf(doc.id)).toBe("review");
    expect(await tierOf()).toBe(2);
    expect(await cases()).toEqual([{ kind: "document_review", subject_id: doc.id, status: "open", closed_by: null }]);
    expect(await outbox()).toEqual([{ key: `verification_review:${doc.id}`, payload: { template: "verification_review", userId: ADA, checkId: doc.id } }]);
  });

  it("an approved document with no name, a provider review and a flagged screen are all held for a person", async () => {
    const noName = await pendingDocument();
    await kyc.setDocumentResult(noName.ref, "approved", null);
    const review = await pendingDocument();
    await kyc.setDocumentResult(review.ref, "review");
    expect(await pollDocuments(deps())).toBe(true);
    expect(await statusOf(noName.id)).toBe("review");
    expect(await statusOf(review.id)).toBe("review");

    await t.owner`update compliance_cases set status = 'closed', closed_at = now(), closed_by = 'test'`;
    await screening.flagPerson("Okafor", "blocked");
    const flagged = await pendingDocument();
    await kyc.setDocumentResult(flagged.ref, "approved", ADA_NAME);
    expect(await pollDocuments(deps())).toBe(true);
    expect(await statusOf(flagged.id)).toBe("review");
    expect(await tierOf()).toBe(2);
    expect((await cases()).filter((c) => c.status === "open")).toEqual([{ kind: "document_review", subject_id: flagged.id, status: "open", closed_by: null }]);
  });

  it("an unknown screen leaves the document pending and the pass unclean", async () => {
    const doc = await pendingDocument();
    await kyc.setDocumentResult(doc.ref, "approved", ADA_NAME);
    await screening.setUnrecognisedPersonResult("Okafor");
    expect(await pollDocuments(deps())).toBe(false);
    expect(await statusOf(doc.id)).toBe("pending");
    expect(await tierOf()).toBe(2);
  });

  it("a rejected document is rejected and the person gets the refusal", async () => {
    const doc = await pendingDocument();
    await kyc.setDocumentResult(doc.ref, "rejected");
    expect(await pollDocuments(deps())).toBe(true);
    expect(await statusOf(doc.id)).toBe("rejected");
    expect(await cases()).toEqual([]);
    expect(await outbox()).toEqual([{ key: `verification_review:${doc.id}:refused`, payload: { template: "verification_review", userId: ADA, checkId: doc.id, refused: true, refusedKind: "document" } }]);
  });

  it("a pending result changes nothing; an unknown result or a throw makes the pass unclean, and the other checks still run", async () => {
    const pending = await pendingDocument();
    expect(await pollDocuments(deps())).toBe(true);
    expect(await statusOf(pending.id)).toBe("pending");

    const unsure = await pendingDocument();
    await kyc.setUnrecognisedDocumentStatus(unsure.ref);
    const approved = await pendingDocument();
    await kyc.setDocumentResult(approved.ref, "approved", ADA_NAME);
    expect(await pollDocuments(deps())).toBe(false);
    expect(await statusOf(unsure.id)).toBe("pending");
    expect(await statusOf(approved.id)).toBe("approved");

    const throwing: KycProvider = { ...kyc, documentResult: (ref) => (ref === pending.ref ? Promise.reject(new Error("socket")) : kyc.documentResult(ref)) };
    logs.length = 0;
    expect(await pollDocuments(deps({ kyc: throwing }))).toBe(false);
    expect(logs.some((l) => l.event === "kyc.document" && l["checkId"] === pending.id && l["outcome"] === "result_unavailable")).toBe(true);
    expect(JSON.stringify(logs)).not.toContain("socket");

    // A failure of our own (the database) is logged by check id and error name, and the pass goes on.
    const broken: UnitOfWork = {
      run: (fn) => t.uow.run((r) => fn({ ...r, accounts: { ...r.accounts, listBankAccountsPublic: () => Promise.reject(new Error("db: Okafor")) } })),
    };
    logs.length = 0;
    expect(await pollDocuments(deps({ uow: broken }))).toBe(false);
    expect(logs.filter((l) => l.event === "kyc.poll").map((l) => [l["checkId"], l["outcome"], l["errorName"]])).toEqual([
      [pending.id, "error", "Error"],
      [unsure.id, "error", "Error"],
    ]);
    expect(JSON.stringify(logs)).not.toContain("Okafor");
  });

  it("a document pending 72 hours opens one case", async () => {
    const doc = await pendingDocument();
    clock.advance(DOCUMENT_REVIEW_AFTER_MS - 1);
    expect(await pollDocuments(deps())).toBe(true);
    expect(await cases()).toEqual([]);
    clock.advance(1);
    expect(await pollDocuments(deps())).toBe(true);
    expect(await pollDocuments(deps())).toBe(true);
    expect(await cases()).toEqual([{ kind: "document_review", subject_id: doc.id, status: "open", closed_by: null }]);
    // Closed by ops without a decision: it is not opened again.
    await t.owner`update compliance_cases set status = 'closed', closed_at = now(), closed_by = 'test'`;
    expect(await pollDocuments(deps())).toBe(true);
    expect(await cases()).toHaveLength(1);
    expect(await statusOf(doc.id)).toBe("pending");
    expect(await outbox()).toEqual([]);
  });

  it("a final result closes the stale-document case it opened", async () => {
    const doc = await pendingDocument();
    clock.advance(DOCUMENT_REVIEW_AFTER_MS);
    await pollDocuments(deps());
    await kyc.setDocumentResult(doc.ref, "approved", ADA_NAME);
    expect(await pollDocuments(deps())).toBe(true);
    expect(await cases()).toEqual([{ kind: "document_review", subject_id: doc.id, status: "closed", closed_by: "kyc-poll" }]);
    expect(await tierOf()).toBe(3);
  });

  it("a recovery document with no user, or no attempt, is rejected at once, with no case and no email", async () => {
    const noUser = await pendingDocument({ userId: null, purpose: "recovery", createdAt: new Date(NOW.getTime() - DOCUMENT_REVIEW_AFTER_MS) });
    const noAttempt = await pendingDocument({ purpose: "recovery" });
    // Even an approval from the provider never completes it.
    await kyc.setDocumentResult(noUser.ref, "approved", ADA_NAME);
    await kyc.setDocumentResult(noAttempt.ref, "approved", ADA_NAME);
    let asked = 0;
    const counting: KycProvider = { ...kyc, documentResult: (ref) => (asked++, kyc.documentResult(ref)) };
    expect(await pollDocuments(deps({ kyc: counting }))).toBe(true);
    expect(asked).toBe(0);
    expect(await statusOf(noUser.id)).toBe("rejected");
    expect(await statusOf(noAttempt.id)).toBe("rejected");
    expect(await t.owner`select 1 from compliance_cases`).toEqual([]);
    expect(await outbox()).toEqual([]);
  });

  it("logs carry ids and outcomes only", async () => {
    const doc = await pendingDocument();
    await kyc.setDocumentResult(doc.ref, "approved", ADA_NAME);
    logs.length = 0;
    await pollDocuments(deps());
    expect(logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toMatch(/Okafor|Chioma|Admiralty/);
  });

  it("a check a person decides while the poll is asking about it gets no stale case", async () => {
    const doc = await pendingDocument({ createdAt: new Date(NOW.getTime() - DOCUMENT_REVIEW_AFTER_MS - 1) });
    // The provider still says pending; meanwhile ops rejects the check (kyc:decide), between the poll's read and its case.
    const racing: KycProvider = {
      ...kyc,
      documentResult: async (ref) => {
        expect(codeOf(await settleCheck(deps(), doc.id, "reject", BY))).toBe("ok");
        return kyc.documentResult(ref);
      },
    };
    expect(await pollDocuments(deps({ kyc: racing }))).toBe(true);
    expect(await statusOf(doc.id)).toBe("rejected");
    expect(await cases()).toEqual([]);
  });

  it("a document approved while the BVN is missing is recorded and leaves tier 2", async () => {
    await dropIds(["bvn"]);
    await config("feature_flags", 2, { ...FLAGS, tier2RequiresBvn: false });
    const doc = await pendingDocument();
    // The flag is turned on while the document is with the provider.
    await config("feature_flags", 3, FLAGS);
    await kyc.setDocumentResult(doc.ref, "approved", ADA_NAME);
    expect(await pollDocuments(deps())).toBe(true);
    expect(await statusOf(doc.id)).toBe("approved");
    expect((await cases()).filter((c) => c.status === "open")).toEqual([]);
    expect(await tierOf()).toBe(2);
    expect(await outbox()).toEqual([]);
    expect(await t.uow.run((r) => r.compliance.hasApprovedTier3Document(ADA))).toBe(true);
  });

  it("with the flag off, a Tier 2 user with a NIN only and an address reaches tier 3 on an approved document", async () => {
    await dropIds(["bvn"]);
    await config("feature_flags", 2, { ...FLAGS, tier2RequiresBvn: false });
    const doc = await pendingDocument();
    await kyc.setDocumentResult(doc.ref, "approved", ADA_NAME);
    expect(await pollDocuments(deps())).toBe(true);
    expect(await statusOf(doc.id)).toBe("approved");
    expect(await tierOf()).toBe(3);
    expect((await outbox()).map((m) => [m.key, m.payload["kind"], m.payload["tier"]])).toEqual([[`identity_verified:${doc.id}`, "document", 3]]);
  });

  it("a rejected document's refusal is the document variant", async () => {
    const doc = await pendingDocument();
    await kyc.setDocumentResult(doc.ref, "rejected");
    await pollDocuments(deps());
    expect((await outbox()).map((m) => m.payload["refusedKind"])).toEqual(["document"]);
  });

});

describe("pollDocuments: recovery documents", () => {
  const BOB = "0192f0a0-0000-7000-8000-0000000000b2";

  beforeEach(async () => {
    await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${BOB}, 'bob', 'Bob', 'ready', 2)`;
  });

  const accountId = async (userId: string, accountNumber: string) =>
    (await t.owner<{ id: string }[]>`select id from bank_accounts where user_id = ${userId} and account_number_last4 = ${accountNumber.slice(-4)}`)[0]?.id;

  /** A recovery attempt that submitted a document, as `recoveryDocument` leaves it (step `contact`). */
  async function recoveryDocument(o: { attemptUser?: string; bankAccountId?: string; step?: "contact" | "verify" | "awaiting_review" | "dead"; identityPassedAt?: Date } = {}) {
    const doc = await pendingDocument({ purpose: "recovery" });
    const attemptId = newId();
    const bankAccountId = o.bankAccountId ?? (await accountId(ADA, "0123456789"));
    if (!bankAccountId) throw new Error("no account");
    await t.uow.run(async (r) => {
      await r.recovery.insertAttempt({ id: attemptId, tokenSha256: attemptId.replace(/-/g, "").padEnd(64, "0"), expiresAt: new Date(NOW.getTime() + 3_600_000), createdAt: NOW });
      const patch = { userId: o.attemptUser ?? ADA, bankAccountId, step: o.step ?? "contact", documentCheckId: doc.id };
      if (!(await r.recovery.advanceAttempt(attemptId, "bank", o.identityPassedAt ? { ...patch, identityPassedAt: o.identityPassedAt } : patch))) throw new Error("not advanced");
    });
    return { ...doc, attemptId };
  }
  const attempt = async (id: string) =>
    (await t.owner<{ step: string; identity_passed_at: Date | null }[]>`select step, identity_passed_at from recovery_attempts where id = ${id}`)[0];

  async function rejectedUnasked(doc: { id: string; ref: string }) {
    await kyc.setDocumentResult(doc.ref, "approved", ADA_NAME);
    let asked = 0;
    const counting: KycProvider = { ...kyc, documentResult: (ref) => (asked++, kyc.documentResult(ref)) };
    const completed: string[] = [];
    expect(await pollDocuments(deps({ kyc: counting, completeRecovery: async (id) => void completed.push(id) }))).toBe(true);
    expect(asked).toBe(0);
    expect(completed).toEqual([]);
    expect(await statusOf(doc.id)).toBe("rejected");
    expect(await t.owner`select 1 from compliance_cases`).toEqual([]);
    expect(await outbox()).toEqual([]);
  }

  it("a document the vendor rejects ends its recovery in the same transaction, whatever step it waits at (M2)", async () => {
    for (const step of ["contact", "verify", "awaiting_review"] as const) {
      const doc = await recoveryDocument({ step });
      await kyc.setDocumentResult(doc.ref, "rejected");
      expect(await pollDocuments(deps())).toBe(true);
      expect(await statusOf(doc.id)).toBe("rejected");
      expect((await attempt(doc.attemptId))?.step).toBe("dead");
    }
    // A recovery stays silent: no refusal email.
    expect(await outbox()).toEqual([]);
  });

  it("ops rejecting a recovery document ends its attempt; a failure ending it rolls the rejection back (M2)", async () => {
    const doc = await recoveryDocument({ step: "awaiting_review" });
    const failing: UnitOfWork = {
      run: (fn) => t.uow.run((r) => fn({ ...r, recovery: { ...r.recovery, advanceAttempt: () => Promise.reject(new Error("db")) } })),
    };
    await expect(settleCheck(deps({ uow: failing }), doc.id, "reject", BY)).rejects.toThrow("db");
    expect(await statusOf(doc.id)).toBe("pending");
    expect((await attempt(doc.attemptId))?.step).toBe("awaiting_review");
    expect(codeOf(await settleCheck(deps(), doc.id, "reject", BY))).toBe("ok");
    expect(await statusOf(doc.id)).toBe("rejected");
    expect((await attempt(doc.attemptId))?.step).toBe("dead");
  });

  it("(a) an attempt resolved to another user than the check's is rejected without asking the provider", async () => {
    await rejectedUnasked(await recoveryDocument({ attemptUser: BOB }));
  });

  it("(b) a dead attempt is rejected without asking the provider", async () => {
    const doc = await recoveryDocument({ step: "dead" });
    await rejectedUnasked(doc);
    expect((await attempt(doc.attemptId))?.identity_passed_at).toBeNull();
  });

  it("(c) a step-1 account that is unverified, or someone else's, is rejected without asking the provider", async () => {
    await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "044", accountNumber: "0987654321", accountName: "OKAFOR ADA CHIOMA", verified: false, now: NOW }));
    await t.uow.run((r) => r.accounts.insertBankAccount({ userId: BOB, bankCode: "033", accountNumber: "0555555555", accountName: "OKAFOR ADA CHIOMA", verified: true, now: NOW }));
    const unverified = await accountId(ADA, "0987654321");
    const bobs = await accountId(BOB, "0555555555");
    if (!unverified || !bobs) throw new Error("no account");
    await rejectedUnasked(await recoveryDocument({ bankAccountId: unverified }));
    await rejectedUnasked(await recoveryDocument({ bankAccountId: bobs }));
  });

  it("(d) a name that matches another verified account of the user, but not the step-1 account, is held for a person, silently", async () => {
    await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "044", accountNumber: "0987654321", accountName: "EZE CHIDI", verified: true, now: NOW }));
    const doc = await recoveryDocument();
    await kyc.setDocumentResult(doc.ref, "approved", { first: "Chidi", middle: null, last: "Eze" });
    const completed: string[] = [];
    expect(await pollDocuments(deps({ completeRecovery: async (id) => void completed.push(id) }))).toBe(true);
    expect(await statusOf(doc.id)).toBe("review");
    expect(await cases()).toEqual([{ kind: "document_review", subject_id: doc.id, status: "open", closed_by: null }]);
    expect(await outbox()).toEqual([]);
    expect(completed).toEqual([]);
    expect((await attempt(doc.attemptId))?.identity_passed_at).toBeNull();
  });

  it("(e) an approved recovery document records identity_passed_at once and completes the attempt once", async () => {
    const doc = await recoveryDocument();
    await kyc.setDocumentResult(doc.ref, "approved", ADA_NAME);
    const completed: string[] = [];
    const spy = async (id: string) => void completed.push(id);
    expect(await pollDocuments(deps({ completeRecovery: spy }))).toBe(true);
    expect(await statusOf(doc.id)).toBe("approved");
    expect(await attempt(doc.attemptId)).toEqual({ step: "contact", identity_passed_at: NOW });
    expect(completed).toEqual([doc.attemptId]);
    expect(await outbox()).toEqual([]);
    // A later pass finds nothing pending: no second completion, nothing overwritten.
    const later = new FixedClock(new Date(NOW.getTime() + 60_000));
    expect(await pollDocuments(deps({ clock: later, completeRecovery: spy }))).toBe(true);
    expect(completed).toEqual([doc.attemptId]);
    expect((await attempt(doc.attemptId))?.identity_passed_at).toEqual(NOW);
  });

  /** The real completion (Task 8), as the worker wires it. */
  const complete = (id: string) => completeRecovery({ uow: t.uow, clock, log, notMeTokenSecret: "not-me-token-secret-0123456789abcdef" }, id);
  const contactChanges = () => t.owner`select 1 from contact_changes`;

  it("an approved recovery document with no user is rejected and never completes", async () => {
    const doc = await pendingDocument({ userId: null, purpose: "recovery" });
    const attemptId = newId();
    await t.uow.run(async (r) => {
      await r.recovery.insertAttempt({ id: attemptId, tokenSha256: attemptId.replace(/-/g, "").padEnd(64, "0"), expiresAt: new Date(NOW.getTime() + 3_600_000), createdAt: NOW });
      await r.recovery.advanceAttempt(attemptId, "bank", { step: "awaiting_review", documentCheckId: doc.id, newContact: { kind: "email", value: "ada@new.example" } });
    });
    await kyc.setDocumentResult(doc.ref, "approved", ADA_NAME);
    expect(await pollDocuments(deps({ completeRecovery: complete }))).toBe(true);
    expect(await statusOf(doc.id)).toBe("rejected");
    // The rejection ends the attempt (M2): the page shows it ended instead of waiting for ever.
    expect(await attempt(attemptId)).toEqual({ step: "dead", identity_passed_at: null });
    expect(await complete(attemptId)).toEqual({ kind: "ok", value: { step: "dead" } });
    expect(await contactChanges()).toEqual([]);
  });

  it("a recovery document approved before the contact step leaves the attempt at contact", async () => {
    const doc = await recoveryDocument();
    await kyc.setDocumentResult(doc.ref, "approved", ADA_NAME);
    expect(await pollDocuments(deps({ completeRecovery: complete }))).toBe(true);
    expect(await statusOf(doc.id)).toBe("approved");
    expect(await attempt(doc.attemptId)).toEqual({ step: "contact", identity_passed_at: NOW });
    expect(await contactChanges()).toEqual([]);
    expect(await t.owner`select value from contacts where user_id = ${ADA}`).toEqual([{ value: "ada@example.com" }]);
  });

  it("(e) a second approval does not overwrite an identity_passed_at already recorded", async () => {
    const earlier = new Date(NOW.getTime() - 3_600_000);
    const doc = await recoveryDocument({ identityPassedAt: earlier });
    await kyc.setDocumentResult(doc.ref, "approved", ADA_NAME);
    const completed: string[] = [];
    expect(await pollDocuments(deps({ completeRecovery: async (id) => void completed.push(id) }))).toBe(true);
    expect(await statusOf(doc.id)).toBe("approved");
    expect((await attempt(doc.attemptId))?.identity_passed_at).toEqual(earlier);
    expect(completed).toEqual([doc.attemptId]);
  });
});

describe("settleCheck (kyc:decide)", () => {
  /**
   * Ada's NIN and BVN, a Tier 1 user holding neither, held for a person: by a flagged screen (`screen_review` rows
   * and an open `person_screen` case) or, with `partial`, by a BVN that only partly matches (`review` rows and an
   * open `id_review` case); with `partial` and `screen`, both. Answers the try's NIN row id (the anchor) and its
   * BVN row id.
   */
  async function heldTry(o: { partial?: boolean; screen?: boolean } = {}): Promise<{ nin: string; bvn: string }> {
    await t.owner`update users set tier = 1 where id = ${ADA}`;
    await dropIds(["nin", "bvn"]);
    await kyc.setIdentity("nin", NIN, ADA_NAME);
    await kyc.setIdentity("bvn", BVN, o.partial ? { ...ADA_NAME, first: "Adaeze" } : ADA_NAME);
    if (!o.partial || o.screen) await screening.flagPerson("Okafor", "review");
    expect(await verifyTier2({ uow: t.uow, clock, kyc, screening, log }, ADA, { nin: NIN, bvn: BVN })).toEqual({ kind: "ok", value: { review: true } });
    const rows = await t.owner<{ id: string; kind: string }[]>`select id, kind from identity_checks where user_id = ${ADA} and kind in ('nin', 'bvn')`;
    const nin = rows.find((c) => c.kind === "nin")?.id;
    const bvn = rows.find((c) => c.kind === "bvn")?.id;
    if (!nin || !bvn) throw new Error("no held try");
    return { nin, bvn };
  }
  /** The anchor of a try held by the person screen. */
  const screenReview = async () => (await heldTry()).nin;

  it("kyc:decide approve on a screen review raises to tier 2", async () => {
    const checkId = await screenReview();
    expect(await settleCheck(deps(), checkId, "approve", BY)).toEqual({ kind: "ok", value: { status: "matched" } });
    expect(await tierOf()).toBe(2);
    expect(await statusOf(checkId)).toBe("matched");
    expect(await t.owner`select kind from verified_ids where user_id = ${ADA} order by kind`).toEqual([{ kind: "bvn" }, { kind: "nin" }]);
    expect(await cases()).toEqual([{ kind: "person_screen", subject_id: checkId, status: "closed", closed_by: BY.actor }]);
    expect(await audits()).toEqual([{ actor: BY.actor, action: "kyc:decide:approve", subject_id: checkId, note: BY.note }]);
    expect((await outbox()).map((m) => m.payload["template"])).toEqual(["verification_review", "identity_verified"]);
    // Run again: the same answer, nothing new written.
    expect(await settleCheck(deps(), checkId, "approve", BY)).toEqual({ kind: "ok", value: { status: "matched" } });
    expect(await audits()).toHaveLength(1);
    expect(await outbox()).toHaveLength(2);
  });

  it("a reject that lands while an approval is being refused is not audited as the approval's outcome", async () => {
    const checkId = await screenReview();
    const BOB = "0192f0a0-0000-7000-8000-0000000000b2";
    await t.owner`insert into users (id, username, display_name, tier) values (${BOB}, 'bob', 'Bob', 2)`;
    await t.uow.run((r) => r.compliance.claimVerifiedId("bvn", BVN, BOB, NOW));
    // Between the approval's failed claim and its `mismatch` write, a second operator rejects the check.
    const racing: UnitOfWork = {
      run: (fn) =>
        t.uow.run((r) =>
          fn({
            ...r,
            compliance: {
              ...r.compliance,
              decideCheck: async (id, status, at) => {
                if (status === "mismatch") expect(codeOf(await settleCheck(deps(), id, "reject", { actor: "ops-cli:other", note: "other" }))).toBe("ok");
                return r.compliance.decideCheck(id, status, at);
              },
            },
          }),
        ),
    };
    const r = await settleCheck(deps({ uow: racing }), checkId, "approve", BY);
    expect(codeOf(r)).toBe("CONFLICT");
    expect(r.kind === "rejected" && r.message).toMatch(/rejected/);
    expect(await statusOf(checkId)).toBe("rejected");
    expect((await audits()).map((a) => a.action)).toEqual(["kyc:decide:reject"]);
    expect((await outbox()).filter((m) => m.key === `verification_review:${checkId}:refused`)).toHaveLength(1);
  });

  it("a re-run after a crash between the tier and the audit closes the case and audits exactly once", async () => {
    const checkId = await screenReview();
    // The first run applied the tier, then died before its second transaction.
    expect(codeOf(await applyTier2(deps(), checkId))).toBe("ok");
    expect((await cases()).map((c) => c.status)).toEqual(["open"]);
    const again = await Promise.all([settleCheck(deps(), checkId, "approve", BY), settleCheck(deps(), checkId, "approve", BY)]);
    expect(again.map(codeOf)).toEqual(["ok", "ok"]);
    expect((await cases()).map((c) => c.status)).toEqual(["closed"]);
    expect(await audits()).toHaveLength(1);
    expect((await outbox()).filter((m) => m.payload["template"] === "identity_verified")).toHaveLength(1);
  });

  it("approve on a screen review whose number was verified elsewhere is ID_IN_USE, closes the case and audits the outcome once", async () => {
    const checkId = await screenReview();
    const BOB = "0192f0a0-0000-7000-8000-0000000000b2";
    await t.owner`insert into users (id, username, display_name, tier) values (${BOB}, 'bob', 'Bob', 2)`;
    await t.uow.run((r) => r.compliance.claimVerifiedId("bvn", BVN, BOB, NOW));
    expect(codeOf(await settleCheck(deps(), checkId, "approve", BY))).toBe("ID_IN_USE");
    expect(await statusOf(checkId)).toBe("mismatch");
    expect(await tierOf()).toBe(1);
    expect((await cases()).map((c) => [c.status, c.closed_by])).toEqual([["closed", BY.actor]]);
    expect(await audits()).toEqual([{ actor: BY.actor, action: "kyc:decide:approve:id_in_use", subject_id: checkId, note: BY.note }]);
    // The same refusal notice as a reject.
    expect((await outbox()).at(-1)).toEqual({ key: `verification_review:${checkId}:refused`, payload: { template: "verification_review", userId: ADA, checkId, refused: true, refusedKind: "id" } });
    // Again: the check is final and settled; nothing more is written.
    expect(codeOf(await settleCheck(deps(), checkId, "approve", BY))).toBe("CONFLICT");
    expect(await audits()).toHaveLength(1);
    expect(JSON.stringify(await audits())).not.toContain(BVN);
  });

  it("approve on a screen review when the user already holds a different BVN is ID_MISMATCH, audited as such", async () => {
    const checkId = await screenReview();
    await t.uow.run((r) => r.compliance.claimVerifiedId("bvn", "29999999901", ADA, NOW));
    expect(codeOf(await settleCheck(deps(), checkId, "approve", BY))).toBe("ID_MISMATCH");
    expect(await statusOf(checkId)).toBe("mismatch");
    expect((await cases()).map((c) => c.status)).toEqual(["closed"]);
    expect((await audits()).map((a) => a.action)).toEqual(["kyc:decide:approve:id_mismatch"]);
  });

  it("a re-run finishes a check left a mismatch with its case open (a crash, or the old behaviour), once", async () => {
    const checkId = await screenReview();
    const BOB = "0192f0a0-0000-7000-8000-0000000000b2";
    await t.owner`insert into users (id, username, display_name, tier) values (${BOB}, 'bob', 'Bob', 2)`;
    await t.uow.run((r) => r.compliance.claimVerifiedId("bvn", BVN, BOB, NOW));
    // The first run's apply step made the check a mismatch, then died before closing and auditing.
    expect(codeOf(await applyTier2(deps(), checkId))).toBe("ID_IN_USE");
    expect((await cases()).map((c) => c.status)).toEqual(["open"]);
    expect(codeOf(await settleCheck(deps(), checkId, "approve", BY))).toBe("CONFLICT");
    expect((await cases()).map((c) => [c.status, c.closed_by])).toEqual([["closed", BY.actor]]);
    expect((await audits()).map((a) => a.action)).toEqual(["kyc:decide:approve:mismatch"]);
    expect(codeOf(await settleCheck(deps(), checkId, "approve", BY))).toBe("CONFLICT");
    expect(await audits()).toHaveLength(1);
  });

  it("reject on a screen review marks it rejected, closes the case, audits and sends the refusal", async () => {
    const checkId = await screenReview();
    expect(await settleCheck(deps(), checkId, "reject", BY)).toEqual({ kind: "ok", value: { status: "rejected" } });
    expect(await statusOf(checkId)).toBe("rejected");
    expect(await tierOf()).toBe(1);
    expect(await t.owner`select 1 from verified_ids`).toEqual([]);
    expect((await cases()).map((c) => [c.status, c.closed_by])).toEqual([["closed", BY.actor]]);
    expect(await audits()).toEqual([{ actor: BY.actor, action: "kyc:decide:reject", subject_id: checkId, note: BY.note }]);
    expect((await outbox()).at(-1)).toEqual({ key: `verification_review:${checkId}:refused`, payload: { template: "verification_review", userId: ADA, checkId, refused: true, refusedKind: "id" } });
    // Idempotent; the other decision is refused.
    expect(await settleCheck(deps(), checkId, "reject", BY)).toEqual({ kind: "ok", value: { status: "rejected" } });
    expect(codeOf(await settleCheck(deps(), checkId, "approve", BY))).toBe("CONFLICT");
    expect(await audits()).toHaveLength(1);
  });

  it("approve on a document in review raises to tier 3, closes its case and audits once", async () => {
    const doc = await pendingDocument();
    await kyc.setDocumentResult(doc.ref, "review");
    await pollDocuments(deps());
    expect(await settleCheck(deps(), doc.id, "approve", BY)).toEqual({ kind: "ok", value: { status: "approved" } });
    expect(await tierOf()).toBe(3);
    expect(await cases()).toEqual([{ kind: "document_review", subject_id: doc.id, status: "closed", closed_by: BY.actor }]);
    expect(await audits()).toEqual([{ actor: BY.actor, action: "kyc:decide:approve", subject_id: doc.id, note: BY.note }]);
    expect(await settleCheck(deps(), doc.id, "approve", BY)).toEqual({ kind: "ok", value: { status: "approved" } });
    expect(await audits()).toHaveLength(1);
    expect((await outbox()).filter((m) => m.payload["template"] === "identity_verified")).toHaveLength(1);
  });

  it("a pending document can be decided too: reject sends the refusal", async () => {
    const doc = await pendingDocument();
    expect(await settleCheck(deps(), doc.id, "reject", { actor: "test", note: null })).toEqual({ kind: "ok", value: { status: "rejected" } });
    expect(await statusOf(doc.id)).toBe("rejected");
    expect(await audits()).toEqual([{ actor: "test", action: "kyc:decide:reject", subject_id: doc.id, note: null }]);
    expect((await outbox()).map((m) => m.payload["refused"])).toEqual([true]);
  });

  it("an unknown check, a non-uuid and an ID check never under review are refused", async () => {
    expect(codeOf(await settleCheck(deps(), newId(), "approve", BY))).toBe("NOT_FOUND");
    expect(codeOf(await settleCheck(deps(), "nope", "approve", BY))).toBe("NOT_FOUND");
    const matched = newId();
    await t.uow.run((r) => r.compliance.insertCheck({ id: matched, userId: ADA, purpose: "tier2", kind: "bvn", number: BVN, providerRef: null, status: "matched", createdAt: NOW, decidedAt: NOW, pairCheckId: null, confirmVerdict: null }));
    expect(codeOf(await settleCheck(deps(), matched, "approve", BY))).toBe("CONFLICT");
    expect(codeOf(await settleCheck(deps(), matched, "reject", BY))).toBe("CONFLICT");
    expect(await audits()).toEqual([]);
  });

  it("approve on a recovery document with no attempt rejects it", async () => {
    const doc = await pendingDocument({ purpose: "recovery" });
    expect(await settleCheck(deps(), doc.id, "approve", BY)).toEqual({ kind: "ok", value: { status: "rejected" } });
    expect(await statusOf(doc.id)).toBe("rejected");
    expect(await outbox()).toEqual([]);
    expect(await audits()).toEqual([{ actor: BY.actor, action: "kyc:decide:approve:rejected_no_target", subject_id: doc.id, note: BY.note }]);
  });

  it("kyc:decide approve on an id_review case raises to tier 2", async () => {
    const { nin, bvn } = await heldTry({ partial: true });
    expect(await settleCheck(deps(), nin, "approve", BY)).toEqual({ kind: "ok", value: { status: "matched" } });
    expect(await tierOf()).toBe(2);
    expect([await statusOf(nin), await statusOf(bvn)]).toEqual(["matched", "matched"]);
    expect(await t.owner`select kind from verified_ids where user_id = ${ADA} order by kind`).toEqual([{ kind: "bvn" }, { kind: "nin" }]);
    expect(await cases()).toEqual([{ kind: "id_review", subject_id: nin, status: "closed", closed_by: BY.actor }]);
    expect(await audits()).toEqual([{ actor: BY.actor, action: "kyc:decide:approve", subject_id: nin, note: BY.note }]);
    expect((await outbox()).filter((m) => m.payload["template"] === "identity_verified").map((m) => m.payload["kind"])).toEqual(["nin_bvn"]);
  });

  it("kyc:decide reject on an id_review pair rejects both checks and closes the case", async () => {
    const { nin, bvn } = await heldTry({ partial: true });
    expect(await settleCheck(deps(), nin, "reject", BY)).toEqual({ kind: "ok", value: { status: "rejected" } });
    expect([await statusOf(nin), await statusOf(bvn)]).toEqual(["rejected", "rejected"]);
    expect(await tierOf()).toBe(1);
    expect(await t.owner`select 1 from verified_ids`).toEqual([]);
    expect(await cases()).toEqual([{ kind: "id_review", subject_id: nin, status: "closed", closed_by: BY.actor }]);
    expect(await audits()).toEqual([{ actor: BY.actor, action: "kyc:decide:reject", subject_id: nin, note: BY.note }]);
  });

  it("kyc:decide by the BVN id then the NIN id is one decision", async () => {
    const approved = await heldTry({ partial: true });
    expect(await settleCheck(deps(), approved.bvn, "approve", BY)).toEqual({ kind: "ok", value: { status: "matched" } });
    expect((await cases()).map((c) => [c.kind, c.subject_id, c.status])).toEqual([["id_review", approved.nin, "closed"]]);
    expect(await audits()).toEqual([{ actor: BY.actor, action: "kyc:decide:approve", subject_id: approved.nin, note: BY.note }]);
    const sent = (await outbox()).length;
    expect(await settleCheck(deps(), approved.nin, "approve", BY)).toEqual({ kind: "ok", value: { status: "matched" } });
    expect(await audits()).toHaveLength(1);
    expect(await outbox()).toHaveLength(sent);
  });

  it("kyc:decide reject by the BVN id then the NIN id is one decision", async () => {
    const { nin, bvn } = await heldTry({ partial: true });
    expect(await settleCheck(deps(), bvn, "reject", BY)).toEqual({ kind: "ok", value: { status: "rejected" } });
    expect((await cases()).map((c) => c.status)).toEqual(["closed"]);
    expect(await settleCheck(deps(), nin, "reject", BY)).toEqual({ kind: "ok", value: { status: "rejected" } });
    expect(await audits()).toEqual([{ actor: BY.actor, action: "kyc:decide:reject", subject_id: nin, note: BY.note }]);
    expect((await outbox()).filter((m) => m.payload["refused"] === true).map((m) => [m.key, m.payload["refusedKind"]])).toEqual([[`verification_review:${nin}:refused`, "id_pair"]]);
  });

  it("a rejected screen-review ID check's refusal is the ID variant", async () => {
    const checkId = await screenReview();
    await settleCheck(deps(), checkId, "reject", BY);
    expect((await outbox()).filter((m) => m.payload["refused"] === true).map((m) => m.payload["refusedKind"])).toEqual(["id"]);
  });

  it("a rejected id_review pair's refusal is the pair variant", async () => {
    const { nin } = await heldTry({ partial: true });
    await settleCheck(deps(), nin, "reject", BY);
    expect((await outbox()).filter((m) => m.payload["refused"] === true)).toEqual([
      { key: `verification_review:${nin}:refused`, payload: { template: "verification_review", userId: ADA, checkId: nin, refused: true, refusedKind: "id_pair" } },
    ]);
  });

  it("a rejected pair that was partial and screen-flagged gets the pair variant", async () => {
    const { nin } = await heldTry({ partial: true, screen: true });
    expect((await cases()).map((c) => c.kind).sort()).toEqual(["id_review", "person_screen"]);
    expect(await settleCheck(deps(), nin, "reject", BY)).toEqual({ kind: "ok", value: { status: "rejected" } });
    expect((await cases()).map((c) => c.status)).toEqual(["closed", "closed"]);
    expect((await outbox()).filter((m) => m.payload["refused"] === true).map((m) => m.payload["refusedKind"])).toEqual(["id_pair"]);
  });

  it("a NIN-only try made with the flag off and approved after it was turned on stores the NIN and raises nothing", async () => {
    await t.owner`update users set tier = 1 where id = ${ADA}`;
    await dropIds(["nin", "bvn"]);
    await config("feature_flags", 2, { ...FLAGS, tier2RequiresBvn: false });
    await kyc.setIdentity("nin", NIN, ADA_NAME);
    await screening.flagPerson("Okafor", "review");
    expect(await verifyTier2({ uow: t.uow, clock, kyc, screening, log }, ADA, { nin: NIN, bvn: null })).toEqual({ kind: "ok", value: { review: true } });
    const [held] = await t.owner<{ id: string }[]>`select id from identity_checks where user_id = ${ADA} and status = 'screen_review'`;
    if (!held) throw new Error("no held try");
    // The flag is turned on before a person decides: the decision uses the rules in force now.
    await config("feature_flags", 3, FLAGS);
    expect(await settleCheck(deps(), held.id, "approve", BY)).toEqual({ kind: "ok", value: { status: "matched" } });
    expect(await tierOf()).toBe(1);
    expect(await statusOf(held.id)).toBe("matched");
    expect(await t.uow.run((r) => r.compliance.kycStatus(ADA))).toEqual({ hasBvn: false, hasNin: true, hasAddress: false });
    expect(await t.owner`select kind from verified_ids where user_id = ${ADA}`).toEqual([{ kind: "nin" }]);
    expect((await cases()).map((c) => [c.kind, c.status])).toEqual([["person_screen", "closed"]]);
    expect(await audits()).toEqual([{ actor: BY.actor, action: "kyc:decide:approve", subject_id: held.id, note: BY.note }]);
    expect((await outbox()).filter((m) => m.payload["template"] === "identity_verified")).toEqual([]);
    // Run again: the same answer, nothing new written.
    expect(await settleCheck(deps(), held.id, "approve", BY)).toEqual({ kind: "ok", value: { status: "matched" } });
    expect(await audits()).toHaveLength(1);
  });

  it("kyc:decide approve on a tier3 document for a user missing the BVN leaves tier 2", async () => {
    await dropIds(["bvn"]);
    const doc = await pendingDocument();
    await kyc.setDocumentResult(doc.ref, "review");
    await pollDocuments(deps());
    expect(await settleCheck(deps(), doc.id, "approve", BY)).toEqual({ kind: "ok", value: { status: "approved" } });
    expect(await statusOf(doc.id)).toBe("approved");
    expect(await tierOf()).toBe(2);
    expect(await audits()).toEqual([{ actor: BY.actor, action: "kyc:decide:approve", subject_id: doc.id, note: BY.note }]);
    expect((await outbox()).filter((m) => m.payload["template"] === "identity_verified")).toEqual([]);
  });

  // "kyc:decide approve completes a pending recovery" is in tools/ops (and recovery/complete.test.ts).
});
