import { newId, usd } from "@settle/contracts";
import { lagosDayStart } from "@settle/domain";
import type { Logger } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { createUnitOfWork } from "../uow.js";
import { testCipher, useTestDb } from "../test/index.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-12-08T10:00:00Z");
const BVN = "22233344455";
const NIN = "11122233344";

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada'), (${BOB}, 'bob', 'Bob')`;
});

/** The database's own error (drizzle wraps it in "Failed query: ..."). */
async function dbError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const cause = (e as { cause?: { message?: string } }).cause;
    return cause?.message ?? (e as Error).message;
  }
  throw new Error("expected the database to refuse");
}

const check = (over: Partial<Parameters<import("@settle/ports").ComplianceRepo["insertCheck"]>[0]> = {}) => ({
  id: newId(),
  userId: ADA as string | null,
  purpose: "tier2" as const,
  kind: "bvn" as const,
  number: BVN as string | null,
  providerRef: null,
  status: "matched" as const,
  createdAt: NOW,
  decidedAt: NOW as Date | null,
  pairCheckId: null as string | null,
  confirmVerdict: null as "match" | "partial" | "no_match" | null,
  ...over,
});

function recordingLog(): Logger & { errors: Array<[string, Record<string, unknown> | undefined]> } {
  const errors: Array<[string, Record<string, unknown> | undefined]> = [];
  const log: Logger & { errors: typeof errors } = {
    errors,
    info: () => {},
    warn: () => {},
    error: (event, fields) => void errors.push([event, fields]),
    child: () => log,
  };
  return log;
}

describe("one ID per account", () => {
  it("claimVerifiedId refuses another user's number", async () => {
    expect(await t.uow.run((r) => r.compliance.claimVerifiedId("bvn", BVN, ADA, NOW))).toBe("claimed");
    expect(await t.uow.run((r) => r.compliance.claimVerifiedId("bvn", BVN, ADA, NOW))).toBe("already_mine");
    expect(await t.uow.run((r) => r.compliance.claimVerifiedId("bvn", BVN, BOB, NOW))).toBe("taken");
    // The same digits as a NIN are another ID.
    expect(await t.uow.run((r) => r.compliance.claimVerifiedId("nin", BVN, BOB, NOW))).toBe("claimed");
    const rows = await t.owner<{ kind: string; number_bidx: string; user_id: string }[]>`select kind, number_bidx, user_id from verified_ids order by kind`;
    expect(rows).toEqual([
      { kind: "bvn", number_bidx: testCipher().index(BVN), user_id: ADA },
      { kind: "nin", number_bidx: testCipher().index(BVN), user_id: BOB },
    ]);
  });

  it("stores the user's numbers and address sealed and reads them back opened; a stored number never changes", async () => {
    expect(await t.uow.run((r) => r.compliance.getKyc(ADA))).toBeNull();
    const address = { line1: "1 Marina", city: "Lagos", state: "Lagos", country: "NG" as const };
    await t.uow.run(async (r) => {
      await r.compliance.setIdNumber(ADA, "bvn", BVN, NOW);
      await r.compliance.setAddress(ADA, address, NOW);
      await r.compliance.setIdNumber(ADA, "bvn", BVN, NOW); // the same number again is a no-op
    });
    expect(await t.uow.run((r) => r.compliance.getKyc(ADA))).toEqual({ bvn: BVN, nin: null, address, updatedAt: NOW });
    expect(await t.uow.run((r) => r.compliance.setIdNumber(ADA, "bvn", "99999999999", NOW))).toBe("already_set");
    expect((await t.uow.run((r) => r.compliance.getKyc(ADA)))?.bvn).toBe(BVN);
  });

  it("setIdNumber answers stored, and the same number again is stored too", async () => {
    expect(await t.uow.run((r) => r.compliance.setIdNumber(ADA, "nin", NIN, NOW))).toBe("stored");
    expect(await t.uow.run((r) => r.compliance.setIdNumber(ADA, "nin", NIN, NOW))).toBe("stored");
  });

  it("a user has one verified number of each kind: a second one is already_set, and nothing is written", async () => {
    expect(await t.uow.run((r) => r.compliance.claimVerifiedId("bvn", BVN, ADA, NOW))).toBe("claimed");
    expect(await t.uow.run((r) => r.compliance.claimVerifiedId("bvn", "99999999999", ADA, NOW))).toBe("already_set");
    expect(await t.owner`select count(*)::int as n from verified_ids`).toEqual([{ n: 1 }]);
  });

  it("idNumberMatches compares by blind index without opening, and kycStatus says only what is stored", async () => {
    expect(await t.uow.run((r) => r.compliance.idNumberMatches(ADA, "bvn", BVN))).toBe("none");
    expect(await t.uow.run((r) => r.compliance.kycStatus(ADA))).toEqual({ hasBvn: false, hasNin: false, hasAddress: false });
    await t.uow.run((r) => r.compliance.setIdNumber(ADA, "bvn", BVN, NOW));
    await t.uow.run((r) => r.compliance.setAddress(ADA, { line1: "1 Marina", city: "Lagos", state: "Lagos", country: "NG" }, NOW));
    // A cipher that refuses to open proves neither read decrypts anything.
    const noOpen = { ...testCipher(), open: () => { throw new Error("opened"); } };
    const uow = createUnitOfWork(t.db, { cipher: noOpen, log: recordingLog() });
    expect(await uow.run((r) => r.compliance.idNumberMatches(ADA, "bvn", BVN))).toBe("match");
    expect(await uow.run((r) => r.compliance.idNumberMatches(ADA, "bvn", "99999999999"))).toBe("differs");
    expect(await uow.run((r) => r.compliance.idNumberMatches(ADA, "nin", NIN))).toBe("none");
    expect(await uow.run((r) => r.compliance.idNumberMatches(BOB, "bvn", BVN))).toBe("none");
    expect(await uow.run((r) => r.compliance.kycStatus(ADA))).toEqual({ hasBvn: true, hasNin: false, hasAddress: true });
  });

  it("a stored number's blind index and sealed value are set once, for the owner and the app role", async () => {
    await t.uow.run(async (r) => {
      await r.compliance.setIdNumber(ADA, "bvn", BVN, NOW);
      await r.compliance.setIdNumber(ADA, "nin", NIN, NOW);
    });
    for (const q of [t.owner, t.db.$client]) {
      await expect(q`update users_kyc set bvn_bidx = 'x'`).rejects.toThrow(/set once/);
      await expect(q`update users_kyc set nin_bidx = 'x'`).rejects.toThrow(/set once/);
      await expect(q`update users_kyc set bvn_sealed = 'x'`).rejects.toThrow(/set once/);
      await expect(q`update users_kyc set nin_sealed = null, nin_bidx = null`).rejects.toThrow(/set once/);
    }
  });
});

describe("identity checks", () => {
  it("a check can be stored with no user", async () => {
    const c = check({ userId: null, purpose: "recovery", kind: "document", number: null, providerRef: "doc_x", status: "pending", decidedAt: null });
    await t.uow.run((r) => r.compliance.insertCheck(c));
    expect(await t.uow.run((r) => r.compliance.checkById(c.id))).toEqual({ ...c });
    // Only a recovery check may have no user.
    expect(await dbError(t.uow.run((r) => r.compliance.insertCheck(check({ userId: null }))))).toMatch(/check constraint/);
  });

  it("checkById opens the number; decideCheck moves an undecided check once", async () => {
    const c = check({ status: "screen_review", decidedAt: null });
    await t.uow.run((r) => r.compliance.insertCheck(c));
    expect(await t.uow.run((r) => r.compliance.checkById(c.id))).toMatchObject({ number: BVN, status: "screen_review" });
    const later = new Date(NOW.getTime() + 60_000);
    expect(await t.uow.run((r) => r.compliance.decideCheck(c.id, "approved", later))).toBe(true);
    expect(await t.uow.run((r) => r.compliance.decideCheck(c.id, "rejected", later))).toBe(false);
    expect(await t.uow.run((r) => r.compliance.checkById(c.id))).toMatchObject({ status: "approved", decidedAt: later });
    expect(await t.uow.run((r) => r.compliance.checkById(newId()))).toBeNull();
  });

  it("the app role cannot update a check's number", async () => {
    const c = check();
    await t.uow.run((r) => r.compliance.insertCheck(c));
    await expect(t.db.$client`update identity_checks set number_sealed = 'x'`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`update identity_checks set number_bidx = 'x'`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`update identity_checks set user_id = ${BOB}`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`update identity_checks set provider_ref = 'x'`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`delete from identity_checks`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`update verified_ids set user_id = ${BOB}`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`delete from verified_ids`).rejects.toThrow(/permission denied/);
  });

  it("a final status and its decided_at never change, for the owner and the app role", async () => {
    const c = check(); // matched, decided at NOW
    await t.uow.run((r) => r.compliance.insertCheck(c));
    for (const q of [t.owner, t.db.$client]) {
      await expect(q`update identity_checks set status = 'approved' where id = ${c.id}`).rejects.toThrow(/is final/);
      await expect(q`update identity_checks set decided_at = ${new Date(NOW.getTime() + 1).toISOString()} where id = ${c.id}`).rejects.toThrow(/set once/);
    }
    // An undecided check has no decided_at; a final one must have it.
    expect(await dbError(t.uow.run((r) => r.compliance.insertCheck(check({ decidedAt: null }))))).toMatch(/check constraint/);
    expect(await dbError(t.uow.run((r) => r.compliance.insertCheck(check({ status: "screen_review", decidedAt: NOW }))))).toMatch(/check constraint/);
    // review is not final: moving there leaves decided_at empty.
    const d = check({ kind: "document", number: null, purpose: "tier3", status: "pending", decidedAt: null });
    await t.uow.run((r) => r.compliance.insertCheck(d));
    expect(await t.uow.run((r) => r.compliance.decideCheck(d.id, "review", NOW))).toBe(true);
    expect(await t.uow.run((r) => r.compliance.checkById(d.id))).toMatchObject({ status: "review", decidedAt: null });
  });

  it("countChecksSince counts only the given kinds since the Lagos day start", async () => {
    const dayStart = lagosDayStart(NOW); // 2026-12-07T23:00:00Z
    const before = new Date(dayStart.getTime() - 1);
    await t.uow.run(async (r) => {
      await r.compliance.insertCheck(check({ createdAt: dayStart }));
      await r.compliance.insertCheck(check({ kind: "nin", number: NIN, purpose: "recovery", createdAt: NOW }));
      await r.compliance.insertCheck(check({ kind: "document", number: null, purpose: "tier3", status: "pending", decidedAt: null, createdAt: NOW }));
      await r.compliance.insertCheck(check({ createdAt: before }));
      await r.compliance.insertCheck(check({ userId: BOB, createdAt: NOW }));
    });
    // The recovery NIN row never counts toward Ada's Tier 2 cap; it counts only as a recovery row.
    expect(await t.uow.run((r) => r.compliance.countChecksSince(ADA, "tier2", ["bvn", "nin"], dayStart))).toBe(1);
    expect(await t.uow.run((r) => r.compliance.countChecksSince(ADA, "recovery", ["bvn", "nin"], dayStart))).toBe(1);
    expect(await t.uow.run((r) => r.compliance.countChecksSince(ADA, "tier3", ["document"], dayStart))).toBe(1);
    expect(await t.uow.run((r) => r.compliance.countChecksSince(ADA, "tier2", ["document"], dayStart))).toBe(0);
    expect(await t.uow.run((r) => r.compliance.countChecksSince(ADA, "tier2", ["bvn"], dayStart))).toBe(1);
    expect(await t.uow.run((r) => r.compliance.countChecksSince(ADA, "tier2", [], dayStart))).toBe(0);
  });

  it("a BVN row stores its pair and verdict, and pairOf finds it", async () => {
    const nin = check({ kind: "nin", number: NIN, status: "review", decidedAt: null });
    const bvn = check({ status: "review", decidedAt: null, pairCheckId: nin.id, confirmVerdict: "partial" });
    await t.uow.run(async (r) => {
      await r.compliance.insertCheck(nin);
      await r.compliance.insertCheck(bvn);
    });
    expect(await t.uow.run((r) => r.compliance.checkById(bvn.id))).toEqual(bvn);
    expect(await t.uow.run((r) => r.compliance.checkById(nin.id))).toMatchObject({ pairCheckId: null, confirmVerdict: null });
    expect(await t.uow.run((r) => r.compliance.pairOf(nin.id))).toEqual(bvn);
    expect(await t.uow.run((r) => r.compliance.pairOf(bvn.id))).toBeNull();
    expect(await t.uow.run((r) => r.compliance.pairOf("not-a-uuid"))).toBeNull();
    // One BVN row per NIN row.
    expect(await dbError(t.uow.run((r) => r.compliance.insertCheck(check({ pairCheckId: nin.id, confirmVerdict: "match" }))))).toMatch(/duplicate key|unique/);
  });

  it("a pair is only allowed on a tier2 BVN row", async () => {
    const nin = check({ kind: "nin", number: NIN });
    await t.uow.run((r) => r.compliance.insertCheck(nin));
    for (const bad of [
      check({ kind: "nin", number: NIN, pairCheckId: nin.id }),
      check({ purpose: "recovery", pairCheckId: nin.id }),
      check({ kind: "document", number: null, purpose: "tier3", status: "pending", decidedAt: null, pairCheckId: nin.id }),
      // A verdict only on a paired row.
      check({ confirmVerdict: "match" }),
    ]) {
      expect(await dbError(t.uow.run((r) => r.compliance.insertCheck(bad)))).toMatch(/check constraint/);
    }
    expect(await dbError(t.owner`insert into identity_checks (id, user_id, purpose, kind, number_sealed, number_bidx, status, decided_at, pair_check_id, confirm_verdict)
      values (${newId()}, ${ADA}, 'tier2', 'bvn', 'x', 'y', 'matched', ${NOW.toISOString()}, ${nin.id}, 'maybe')`)).toMatch(/check constraint/);
  });

  it("the app role cannot change pair_check_id", async () => {
    const nin = check({ kind: "nin", number: NIN });
    const bvn = check({ pairCheckId: nin.id, confirmVerdict: "match" });
    await t.uow.run(async (r) => {
      await r.compliance.insertCheck(nin);
      await r.compliance.insertCheck(bvn);
    });
    await expect(t.db.$client`update identity_checks set pair_check_id = null where id = ${bvn.id}`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`update identity_checks set confirm_verdict = 'no_match' where id = ${bvn.id}`).rejects.toThrow(/permission denied/);
  });

  it("countChecksSince skips paired rows", async () => {
    const nin = check({ kind: "nin", number: NIN, status: "mismatch" });
    await t.uow.run(async (r) => {
      await r.compliance.insertCheck(nin);
      await r.compliance.insertCheck(check({ status: "mismatch", pairCheckId: nin.id, confirmVerdict: "no_match" }));
      // An unpaired BVN try counts; a recovery BVN try is unpaired too, but counts only as recovery.
      await r.compliance.insertCheck(check({ status: "mismatch" }));
      await r.compliance.insertCheck(check({ purpose: "recovery", status: "mismatch" }));
    });
    expect(await t.uow.run((r) => r.compliance.countChecksSince(ADA, "tier2", ["bvn", "nin"], lagosDayStart(NOW)))).toBe(2);
    expect(await t.uow.run((r) => r.compliance.countChecksSince(ADA, "tier2", ["bvn"], lagosDayStart(NOW)))).toBe(1);
    expect(await t.uow.run((r) => r.compliance.countChecksSince(ADA, "recovery", ["bvn"], lagosDayStart(NOW)))).toBe(1);
  });

  it("hasApprovedTier3Document sees only an approved tier3 document of that user", async () => {
    const doc = (over: object = {}) => check({ kind: "document", number: null, purpose: "tier3", status: "pending", decidedAt: null, ...over });
    const has = (userId: string) => t.uow.run((r) => r.compliance.hasApprovedTier3Document(userId));
    const pending = doc();
    await t.uow.run(async (r) => {
      await r.compliance.insertCheck(pending);
      await r.compliance.insertCheck(doc({ status: "rejected", decidedAt: NOW }));
      await r.compliance.insertCheck(doc({ purpose: "recovery", status: "approved", decidedAt: NOW }));
      await r.compliance.insertCheck(doc({ userId: BOB, status: "approved", decidedAt: NOW }));
    });
    expect(await has(ADA)).toBe(false);
    expect(await has(BOB)).toBe(true);
    await t.uow.run((r) => r.compliance.decideCheck(pending.id, "approved", NOW));
    expect(await has(ADA)).toBe(true);
  });

  it("pendingCheckOf is the newest pending check; pendingDocuments lists pending documents oldest first", async () => {
    const older = check({ kind: "document", number: null, purpose: "tier3", status: "pending", decidedAt: null, providerRef: "doc_1", createdAt: new Date(NOW.getTime() - 1000) });
    const newer = check({ kind: "document", number: null, purpose: "tier3", status: "pending", decidedAt: null, providerRef: "doc_2", createdAt: NOW });
    const orphan = check({ userId: null, kind: "document", number: null, purpose: "recovery", status: "pending", decidedAt: null, providerRef: "doc_3", createdAt: NOW });
    expect(await t.uow.run((r) => r.compliance.pendingCheckOf(ADA))).toBeNull();
    await t.uow.run(async (r) => {
      for (const c of [newer, older, orphan, check()]) await r.compliance.insertCheck(c);
    });
    expect(await t.uow.run((r) => r.compliance.pendingCheckOf(ADA))).toEqual({ checkId: newer.id, since: NOW });
    const docs = await t.uow.run((r) => r.compliance.pendingDocuments(10));
    expect(docs.map((d) => d.id)).toEqual([older.id, ...[newer.id, orphan.id].sort()]);
    expect(docs[0]).toEqual({ id: older.id, userId: ADA, purpose: "tier3", providerRef: "doc_1", createdAt: older.createdAt });
    expect(await t.uow.run((r) => r.compliance.pendingDocuments(1))).toHaveLength(1);
    // A recovery document is never the user's pending tier check, however new.
    await t.uow.run((r) => r.compliance.insertCheck(check({ kind: "document", number: null, purpose: "recovery", status: "pending", decidedAt: null, createdAt: new Date(NOW.getTime() + 1000) })));
    expect(await t.uow.run((r) => r.compliance.pendingCheckOf(ADA))).toEqual({ checkId: newer.id, since: NOW });
  });

  it("pendingDocuments pages after a (created_at, id) cursor, so checks that never resolve cannot starve the rest", async () => {
    const made = [0, 1, 2].map((i) =>
      check({ kind: "document", number: null, purpose: "tier3", status: "pending", decidedAt: null, providerRef: `doc_page_${i}`, createdAt: new Date(NOW.getTime() + 1000 * i) }),
    );
    await t.uow.run(async (r) => {
      for (const c of made) await r.compliance.insertCheck(c);
    });
    const first = await t.uow.run((r) => r.compliance.pendingDocuments(2));
    expect(first.map((d) => d.id)).toEqual([made[0]?.id, made[1]?.id]);
    const last = first.at(-1);
    if (!last) throw new Error("empty page");
    const next = await t.uow.run((r) => r.compliance.pendingDocuments(2, { createdAt: last.createdAt, id: last.id }));
    expect(next.map((d) => d.id)).toEqual([made[2]?.id]);
    // The same instant: the id breaks the tie.
    const at = new Date(NOW.getTime() + 2000);
    const twin = check({ kind: "document", number: null, purpose: "tier3", status: "pending", decidedAt: null, providerRef: "doc_page_twin", createdAt: at });
    await t.uow.run((r) => r.compliance.insertCheck(twin));
    const [lo, hi] = [made[2]?.id ?? "", twin.id].sort();
    const tail = await t.uow.run((r) => r.compliance.pendingDocuments(5, { createdAt: at, id: lo ?? "" }));
    expect(tail.map((d) => d.id)).toEqual([hi]);
  });
});

describe("cases", () => {
  it("a second open case of the same kind and subject is not opened, and only the opening call alerts", async () => {
    const log = recordingLog();
    const uow = createUnitOfWork(t.db, { cipher: testCipher(), log });
    const c = { id: newId(), userId: ADA, kind: "person_screen" as const, subjectId: "chk-1", openedAt: NOW };
    expect(await uow.run((r) => r.compliance.openCase(c))).toBe(true);
    expect(await uow.run((r) => r.compliance.openCase({ ...c, id: newId() }))).toBe(false);
    expect(log.errors).toEqual([["compliance.case_opened", { caseId: c.id, kind: "person_screen" }]]);
    // Another subject or another kind is another case.
    expect(await uow.run((r) => r.compliance.openCase({ ...c, id: newId(), subjectId: "chk-2" }))).toBe(true);
    expect(await uow.run((r) => r.compliance.openCase({ ...c, id: newId(), kind: "document_review" }))).toBe(true);
    // A rolled-back open raises no alert.
    await expect(uow.run(async (r) => {
      await r.compliance.openCase({ ...c, id: newId(), subjectId: "chk-3" });
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    expect(log.errors).toHaveLength(3);
    // Once closed, the same subject may open again.
    expect(await uow.run((r) => r.compliance.closeCase(c.id, "ops-cli:ada", "cleared", NOW))).toBe(true);
    expect(await uow.run((r) => r.compliance.closeCase(c.id, "ops-cli:ada", "again", NOW))).toBe(false);
    expect(await uow.run((r) => r.compliance.openCase({ ...c, id: newId() }))).toBe(true);
  });

  it("an id_review case opens", async () => {
    const subjectId = newId();
    expect(await t.uow.run((r) => r.compliance.openCase({ id: newId(), userId: ADA, kind: "id_review", subjectId, openedAt: NOW }))).toBe(true);
    expect(await t.uow.run((r) => r.compliance.openCasesOf(ADA))).toEqual([expect.objectContaining({ kind: "id_review", subjectId })]);
  });

  it("lists cases by status and reads a user's open cases", async () => {
    const a = { id: newId(), userId: ADA, kind: "not_me" as const, subjectId: newId(), openedAt: NOW };
    const b = { id: newId(), userId: ADA, kind: "receive_over_threshold" as const, subjectId: "2026-12-08", openedAt: new Date(NOW.getTime() + 1) };
    await t.uow.run(async (r) => {
      await r.compliance.openCase(a);
      await r.compliance.openCase(b);
      await r.compliance.closeCase(a.id, "ops-cli:ada", "ok", NOW);
    });
    expect(await t.uow.run((r) => r.compliance.openCasesOf(ADA))).toEqual([{ id: b.id, kind: "receive_over_threshold", subjectId: "2026-12-08" }]);
    expect(await t.uow.run((r) => r.compliance.openCasesOf(BOB))).toEqual([]);
    expect((await t.uow.run((r) => r.compliance.listCases("open"))).map((c) => c.id)).toEqual([b.id]);
    expect(await t.uow.run((r) => r.compliance.listCases("closed"))).toEqual([
      { ...a, status: "closed", closedAt: NOW, closedBy: "ops-cli:ada", note: "ok" },
    ]);
    expect(await t.uow.run((r) => r.compliance.listCases())).toHaveLength(2);
    await expect(t.db.$client`update compliance_cases set user_id = ${BOB}`).rejects.toThrow(/permission denied/);
    expect(await dbError(t.owner`update compliance_cases set status = 'open', closed_at = null, closed_by = null where id = ${a.id}`)).toMatch(/closed once/);
    expect(await dbError(t.owner`update compliance_cases set note = 'rewritten' where id = ${a.id}`)).toMatch(/closed once/);
    await expect(t.db.$client`update compliance_cases set note = 'rewritten' where id = ${a.id}`).rejects.toThrow(/closed once/);
  });
});

describe("ops_audit", () => {
  it("caseExists sees open and closed cases of one user, kind and subject; audited sees an action on a subject", async () => {
    const subject = newId();
    const id = newId();
    const exists = (userId: string, kind: "document_review" | "person_screen", s: string) => t.uow.run((r) => r.compliance.caseExists(userId, kind, s));
    expect(await exists(ADA, "document_review", subject)).toBe(false);
    await t.uow.run((r) => r.compliance.openCase({ id, userId: ADA, kind: "document_review", subjectId: subject, openedAt: NOW }));
    expect(await exists(ADA, "document_review", subject)).toBe(true);
    await t.uow.run((r) => r.compliance.closeCase(id, "ops-cli:ada", null, NOW));
    expect(await exists(ADA, "document_review", subject)).toBe(true);
    expect(await exists(ADA, "person_screen", subject)).toBe(false);
    expect(await exists(BOB, "document_review", subject)).toBe(false);

    expect(await t.uow.run((r) => r.compliance.audited("kyc:decide:approve", subject))).toBe(false);
    await t.uow.run((r) => r.compliance.audit({ at: NOW, actor: "ops-cli:ada", action: "kyc:decide:approve", subjectId: subject, note: null }));
    expect(await t.uow.run((r) => r.compliance.audited("kyc:decide:approve", subject))).toBe(true);
    expect(await t.uow.run((r) => r.compliance.audited("kyc:decide:reject", subject))).toBe(false);
    expect(await t.uow.run((r) => r.compliance.audited("kyc:decide:approve", newId()))).toBe(false);
    // An outcome-suffixed action counts as the action; another action sharing a prefix does not.
    const other = newId();
    await t.uow.run((r) => r.compliance.audit({ at: NOW, actor: "ops-cli:ada", action: "kyc:decide:approve:id_in_use", subjectId: other, note: null }));
    expect(await t.uow.run((r) => r.compliance.audited("kyc:decide:approve", other))).toBe(true);
    expect(await t.uow.run((r) => r.compliance.audited("kyc:decide:app", other))).toBe(false);
    expect(await t.uow.run((r) => r.compliance.audited("kyc:decide:approve:id_mismatch", other))).toBe(false);
  });

  it("ops_audit refuses update, delete and truncate, even for the owner", async () => {
    await t.uow.run((r) => r.compliance.audit({ at: NOW, actor: "ops-cli:ada", action: "case:close", subjectId: "c1", note: "ok" }));
    expect(await t.owner`select actor, action, subject_id, note from ops_audit`).toEqual([{ actor: "ops-cli:ada", action: "case:close", subject_id: "c1", note: "ok" }]);
    await expect(t.owner`update ops_audit set note = 'x'`).rejects.toThrow(/append-only/);
    await expect(t.owner`delete from ops_audit`).rejects.toThrow(/append-only/);
    await expect(t.owner`truncate ops_audit`).rejects.toThrow(/append-only/);
    await expect(t.db.$client`update ops_audit set note = 'x'`).rejects.toThrow(/permission denied/);
    expect(await t.owner`select count(*)::int as n from ops_audit`).toEqual([{ n: 1 }]);
  });
});

describe("notices", () => {
  it("marks each notice once per user and Lagos day", async () => {
    expect(await t.uow.run((r) => r.compliance.markLimitNotice(ADA, "2026-12-08", "reached"))).toBe(true);
    expect(await t.uow.run((r) => r.compliance.markLimitNotice(ADA, "2026-12-08", "reached"))).toBe(false);
    expect(await t.uow.run((r) => r.compliance.markLimitNotice(ADA, "2026-12-09", "reached"))).toBe(true);
    expect(await t.uow.run((r) => r.compliance.markLimitNotice(BOB, "2026-12-08", "reached"))).toBe(true);
    expect(await t.uow.run((r) => r.compliance.markReceiveNotice(ADA, "2026-12-08"))).toBe(true);
    expect(await t.uow.run((r) => r.compliance.markReceiveNotice(ADA, "2026-12-08"))).toBe(false);
    await expect(t.uow.run((r) => r.compliance.markReceiveNotice(ADA, "8 Dec"))).rejects.toThrow(/YYYY-MM-DD/);
  });
});

describe("receivedSince", () => {
  async function deposit(o: { amount: bigint; at: Date; fromSettle?: boolean; transfer?: boolean; payoutRefund?: boolean; status?: "credited" | "unsupported"; userId?: string }) {
    const id = newId();
    const tx = "0x" + id.replace(/-/g, "").repeat(2);
    const key = `deposit:base:${tx}:0`;
    const status = o.status ?? "credited";
    // A credited deposit commits only with its journal entry; an entry with no postings is enough here.
    if (status === "credited") await t.owner`insert into journal_entries (id, idempotency_key, kind, cause, created_at) values (${newId()}, ${key}, 'deposit', '{}'::jsonb, ${o.at})`;
    await t.owner`insert into deposits (id, chain, tx_hash, log_index, user_id, to_address, token_contract, asset, raw_amount, amount, status, entry_key, from_settle, created_at)
      values (${id}, 'base', ${tx}, 0, ${o.userId ?? ADA}, '0xabc', '0xusdc', 'USDC', ${o.amount.toString()}, ${status === "credited" ? o.amount.toString() : null}, ${status}, ${status === "credited" ? key : null}, ${o.fromSettle ?? false}, ${o.at})`;
    if (o.transfer) await linkToTransfer(id);
    if (o.payoutRefund) await linkToPayout(id);
  }
  async function linkToPayout(depositId: string) {
    await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA", verified: true, now: NOW }));
    const [{ id: bank } = { id: "" }] = await t.owner<{ id: string }[]>`select id from bank_accounts`;
    const q = newId();
    const p = newId();
    await t.owner`insert into payout_quotes (id, user_id, bank_account_id, amount_usd, fee_bps, fee_usd, provider_rate, effective_rate, ngn_gross_kobo, fee_ngn_kobo, ngn_net_kobo, expires_at, provider_expires_at, fee_version, risk_version, limits_version, created_at)
      values (${q}, ${ADA}, ${bank}, 23000000, 80, 0, '1416.74', '1416.74', 100, 0, 100, ${NOW}, ${NOW}, 1, 1, 1, ${NOW})`;
    await t.owner`insert into payouts (id, user_id, serial, quote_id, bank_account_id, bank_label, amount_usd, fee_usd, fee_bps,
        ngn_net_kobo, effective_rate, funding_mode, state, fee_version, risk_version, limits_version, created_at, updated_at)
      values (${p}, ${ADA}, ${"S-" + q}, ${q}, ${bank}, 'GTBank 6789', 23000000, 0, 80, 100, '1416.74', 'deposit_address', 'returned', 1, 1, 1, ${NOW}, ${NOW})`;
    await t.owner`update deposits set payout_id = ${p} where id = ${depositId}`;
  }
  async function linkToTransfer(depositId: string) {
    const q = newId();
    const tr = newId();
    await t.owner`insert into transfer_quotes (id, user_id, kind, recipient_user_id, to_address, amount_usd, buffer_usd, estimate_usd, risk_version, limits_version, flags_version, expires_at)
      values (${q}, ${BOB}, 'send', ${ADA}, '0xabc', 1000000, 0, 0, 1, 1, 1, ${NOW})`;
    await t.owner`insert into transfers (id, user_id, serial, quote_id, kind, recipient_user_id, to_address, amount_usd, buffer_usd, state)
      values (${tr}, ${BOB}, ${"T" + tr.slice(0, 8)}, ${q}, 'send', ${ADA}, '0xabc', 1000000, 0, 'completed')`;
    await t.owner`update deposits set transfer_id = ${tr} where id = ${depositId}`;
  }

  it("receivedSince excludes Settle transfer credits and cash-out refunds", async () => {
    const since = lagosDayStart(NOW);
    await deposit({ amount: 5_000_000n, at: NOW });
    await deposit({ amount: 7_000_000n, at: since });
    await deposit({ amount: 100_000_000n, at: new Date(since.getTime() - 1) }); // yesterday
    await deposit({ amount: 11_000_000n, at: NOW, fromSettle: true }); // a send, not yet linked
    await deposit({ amount: 13_000_000n, at: NOW, fromSettle: true, transfer: true }); // a send
    await deposit({ amount: 17_000_000n, at: NOW, status: "unsupported" });
    await deposit({ amount: 19_000_000n, at: NOW, userId: BOB });
    await deposit({ amount: 23_000_000n, at: NOW, payoutRefund: true }); // a cash-out coming back
    expect(await t.uow.run((r) => r.compliance.receivedSince(ADA, since))).toBe(usd(12_000_000n));
    expect(await t.uow.run((r) => r.compliance.receivedSince(ADA, new Date(NOW.getTime() + 1)))).toBe(usd(0n));
  });

  it("receivedSince with `before` counts only up to it, exclusive", async () => {
    const since = lagosDayStart(NOW);
    const next = new Date(since.getTime() + 86_400_000);
    await deposit({ amount: 5_000_000n, at: since });
    await deposit({ amount: 7_000_000n, at: new Date(next.getTime() - 1) });
    await deposit({ amount: 11_000_000n, at: next }); // the next Lagos day
    expect(await t.uow.run((r) => r.compliance.receivedSince(ADA, since))).toBe(usd(23_000_000n));
    expect(await t.uow.run((r) => r.compliance.receivedSince(ADA, since, next))).toBe(usd(12_000_000n));
  });
});

describe("sealed columns", () => {
  it("sealed columns never hold plaintext", async () => {
    const email = "ada.secret@example.com";
    const phone = "+2348012345678";
    await t.uow.run(async (r) => {
      await r.compliance.insertCheck(check());
      await r.compliance.insertCheck(check({ kind: "nin", number: NIN }));
      await r.compliance.setIdNumber(ADA, "bvn", BVN, NOW);
      await r.compliance.setIdNumber(ADA, "nin", NIN, NOW);
      await r.compliance.setAddress(ADA, { line1: "17 Secret Close", city: "Ikeja", state: "Lagos", country: "NG" }, NOW);
      await r.recovery.insertContactChange({
        id: newId(), userId: ADA, attemptId: newId(),
        oldContacts: [{ kind: "phone", value: phone }], newContact: { kind: "email", value: email },
        notMeTokenSha256: "sha-1", notMeExpiresAt: NOW, holdUntil: NOW, createdAt: NOW,
      });
    });
    const dump = JSON.stringify([
      await t.owner`select * from identity_checks`,
      await t.owner`select * from users_kyc`,
      await t.owner`select * from contact_changes`,
      await t.owner`select * from verified_ids`,
    ]);
    for (const secret of [BVN, NIN, "Secret Close", email, "ada.secret", phone, "8012345678"]) expect(dump).not.toContain(secret);
    const [k] = await t.owner<{ bvn_sealed: string; nin_sealed: string; address_sealed: string }[]>`select * from users_kyc`;
    expect(testCipher().open(k?.bvn_sealed ?? "", "users_kyc.bvn")).toBe(BVN);
    expect(testCipher().open(k?.nin_sealed ?? "", "users_kyc.nin")).toBe(NIN);
    expect(JSON.parse(testCipher().open(k?.address_sealed ?? "", "users_kyc.address"))).toMatchObject({ line1: "17 Secret Close" });
    const [cc] = await t.owner<{ old_contacts_sealed: string; new_contact_sealed: string; new_contact_bidx: string }[]>`select * from contact_changes`;
    expect(JSON.parse(testCipher().open(cc?.old_contacts_sealed ?? "", "contact_changes.old_contacts"))).toEqual([{ kind: "phone", value: phone }]);
    expect(testCipher().open(cc?.new_contact_sealed ?? "", "contact_changes.new_contact")).toBe(email);
    expect(cc?.new_contact_bidx).toBe(testCipher().index(email));
  });
});

describe("bvnOutcomesSince", () => {
  it("bvnOutcomesSince counts only final BVN checks since the time", async () => {
    const since = new Date("2026-12-08T09:00:00Z");
    const at = (m: number) => new Date(since.getTime() + m * 60_000);
    const add = (over: Parameters<typeof check>[0]) => t.uow.run((r) => r.compliance.insertCheck(check(over)));
    await add({ number: "22233344401", status: "not_found", createdAt: at(1) });
    await add({ number: "22233344402", status: "not_found", createdAt: at(2) });
    await add({ number: "22233344403", status: "matched", createdAt: at(3) });
    await add({ number: "22233344404", status: "mismatch", createdAt: at(4) });
    await add({ number: "22233344405", status: "pending", decidedAt: null, createdAt: at(5) });
    await add({ number: "22233344406", status: "not_found", createdAt: at(-1) });
    await add({ kind: "nin", number: "11122233301", status: "not_found", createdAt: at(6) });
    await add({ kind: "document", number: null, providerRef: "d1", status: "approved", createdAt: at(7) });
    expect(await t.uow.run((r) => r.compliance.bvnOutcomesSince(since))).toEqual({ answered: 4, notFound: 2 });
    expect(await t.uow.run((r) => r.compliance.bvnOutcomesSince(at(60)))).toEqual({ answered: 0, notFound: 0 });
  });
});
