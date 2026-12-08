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
    expect(await dbError(t.uow.run((r) => r.compliance.setIdNumber(ADA, "bvn", "99999999999", NOW)))).toMatch(/set once/);
    expect((await t.uow.run((r) => r.compliance.getKyc(ADA)))?.bvn).toBe(BVN);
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
    await expect(t.db.$client`delete from identity_checks`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`update verified_ids set user_id = ${BOB}`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`delete from verified_ids`).rejects.toThrow(/permission denied/);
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
    expect(await t.uow.run((r) => r.compliance.countChecksSince(ADA, ["bvn", "nin"], dayStart))).toBe(2);
    expect(await t.uow.run((r) => r.compliance.countChecksSince(ADA, ["document"], dayStart))).toBe(1);
    expect(await t.uow.run((r) => r.compliance.countChecksSince(ADA, ["bvn"], dayStart))).toBe(1);
    expect(await t.uow.run((r) => r.compliance.countChecksSince(ADA, [], dayStart))).toBe(0);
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

  it("lists cases by status and reads a user's open cases", async () => {
    const a = { id: newId(), userId: ADA, kind: "not_me" as const, subjectId: newId(), openedAt: NOW };
    const b = { id: newId(), userId: ADA, kind: "receive_over_threshold" as const, subjectId: "2026-12-08", openedAt: new Date(NOW.getTime() + 1) };
    await t.uow.run(async (r) => {
      await r.compliance.openCase(a);
      await r.compliance.openCase(b);
      await r.compliance.closeCase(a.id, "ops-cli:ada", "ok", NOW);
    });
    expect(await t.uow.run((r) => r.compliance.openCasesOf(ADA))).toEqual([{ id: b.id, kind: "receive_over_threshold" }]);
    expect(await t.uow.run((r) => r.compliance.openCasesOf(BOB))).toEqual([]);
    expect((await t.uow.run((r) => r.compliance.listCases("open"))).map((c) => c.id)).toEqual([b.id]);
    expect(await t.uow.run((r) => r.compliance.listCases("closed"))).toEqual([
      { ...a, status: "closed", closedAt: NOW, closedBy: "ops-cli:ada", note: "ok" },
    ]);
    expect(await t.uow.run((r) => r.compliance.listCases())).toHaveLength(2);
    await expect(t.db.$client`update compliance_cases set user_id = ${BOB}`).rejects.toThrow(/permission denied/);
    expect(await dbError(t.owner`update compliance_cases set status = 'open', closed_at = null, closed_by = null where id = ${a.id}`)).toMatch(/closed once/);
  });
});

describe("ops_audit", () => {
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
  async function deposit(o: { amount: bigint; at: Date; fromSettle?: boolean; transfer?: boolean; status?: "credited" | "unsupported"; userId?: string }) {
    const id = newId();
    const tx = "0x" + id.replace(/-/g, "").repeat(2);
    const key = `deposit:base:${tx}:0`;
    const status = o.status ?? "credited";
    // A credited deposit commits only with its journal entry; an entry with no postings is enough here.
    if (status === "credited") await t.owner`insert into journal_entries (id, idempotency_key, kind, cause, created_at) values (${newId()}, ${key}, 'deposit', '{}'::jsonb, ${o.at})`;
    await t.owner`insert into deposits (id, chain, tx_hash, log_index, user_id, to_address, token_contract, asset, raw_amount, amount, status, entry_key, from_settle, created_at)
      values (${id}, 'base', ${tx}, 0, ${o.userId ?? ADA}, '0xabc', '0xusdc', 'USDC', ${o.amount.toString()}, ${status === "credited" ? o.amount.toString() : null}, ${status}, ${status === "credited" ? key : null}, ${o.fromSettle ?? false}, ${o.at})`;
    if (o.transfer) await linkToTransfer(id);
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

  it("receivedSince excludes Settle transfer credits", async () => {
    const since = lagosDayStart(NOW);
    await deposit({ amount: 5_000_000n, at: NOW });
    await deposit({ amount: 7_000_000n, at: since });
    await deposit({ amount: 100_000_000n, at: new Date(since.getTime() - 1) }); // yesterday
    await deposit({ amount: 11_000_000n, at: NOW, fromSettle: true }); // a send, not yet linked
    await deposit({ amount: 13_000_000n, at: NOW, fromSettle: true, transfer: true }); // a send
    await deposit({ amount: 17_000_000n, at: NOW, status: "unsupported" });
    await deposit({ amount: 19_000_000n, at: NOW, userId: BOB });
    expect(await t.uow.run((r) => r.compliance.receivedSince(ADA, since))).toBe(usd(12_000_000n));
    expect(await t.uow.run((r) => r.compliance.receivedSince(ADA, new Date(NOW.getTime() + 1)))).toBe(usd(0n));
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
