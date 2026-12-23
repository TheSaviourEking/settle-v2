import { newId, usd, type AccountKind, type AdminRole, type JournalDraft } from "@settle/contracts";
import { depositEntry, holder, payoutCompleteEntry, payoutReserveEntry, settleFees, settleFeeWallet, userAvailable, userReserved, type AdjustmentSpec } from "@settle/domain";
import { FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { notMeToken } from "../compliance/notices.js";
import type { AdminCaller } from "./auth.js";
import { decideAdjustment, proposeAdjustment } from "../recon/adjustments.js";
import { READ_LIMITS, readAdjustments, readCase, readCases, readJournal, readJournalEntry, readOverview, readReconCase, readReconCases, readSearch, readUser, type ReadDeps } from "./reads.js";

const t = useTestDb();
const NOW = new Date("2026-12-10T10:00:00Z");
const DAY = 86_400_000;
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const HOLDER = holder("fake", "acc1", "USDC");
const M = 1_000_000n;
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
let bankId = "";
const deps = (): ReadDeps => ({ uow: t.adminUow, clock: new FixedClock(NOW) });

const callers: Partial<Record<AdminRole, AdminCaller>> = {};
async function caller(role: AdminRole): Promise<AdminCaller> {
  const id = newId();
  await t.adminUow.run((r) => r.admin.insertAdmin({ id, email: `${role}@settle.test`, name: `The ${role}`, role, status: "active", invitedBy: null, createdAt: NOW }));
  return (callers[role] = { adminId: id, role, name: `The ${role}`, sessionId: newId(), requestId: `req-${role}`, auth: "passkey:platform", sudoUntil: NOW });
}

const kindOf = (key: string): AccountKind =>
  key === HOLDER ? "holder" : key === settleFees() ? "settle_fees" : key === settleFeeWallet() ? "settle_fee_wallet" : key.endsWith(":reserved") ? "user_reserved" : "user_available";

async function post(d: JournalDraft): Promise<string> {
  return t.uow.run(async (r) => {
    for (const p of d.postings) await r.ledger.ensureAccount(p.accountKey, kindOf(p.accountKey));
    return (await r.ledger.post(d)).entryId;
  });
}

/** Posts `d` with its entry at `at` (the owner inserts it: the repo stamps the real time). */
async function postAt(d: JournalDraft, at: Date): Promise<string> {
  await t.uow.run(async (r) => {
    for (const p of d.postings) await r.ledger.ensureAccount(p.accountKey, kindOf(p.accountKey));
  });
  const id = newId();
  await t.owner.begin(async (sql) => {
    await sql`insert into journal_entries (id, kind, idempotency_key, cause, created_at) values (${id}, ${d.kind}, ${d.idempotencyKey}, ${sql.json(d.cause)}, ${at})`;
    for (const p of d.postings) await sql`insert into postings (entry_id, account_key, amount) values (${id}, ${p.accountKey}, ${String(p.amount)})`;
  });
  return id;
}

let txN = 0;
/** A credited deposit seen at `at`; credited (its journal entry) at `creditedAt`, else now. */
async function deposit(amount: bigint, at: Date, creditedAt?: Date): Promise<string> {
  const txHash = `0x${(++txN).toString(16).padStart(64, "0")}`;
  const d = depositEntry({ userId: ADA, provider: "fake", providerAccountId: "acc1", asset: "USDC", chain: "base", txHash, logIndex: 0, amount: usd(amount) });
  const entryId = creditedAt ? await postAt(d, creditedAt) : await post(d);
  await t.owner`insert into deposits (id, chain, tx_hash, log_index, user_id, to_address, token_contract, asset, raw_amount, amount, status, entry_key, created_at)
    values (${newId()}, 'base', ${txHash}, 0, ${ADA}, '0xabc', '0xusdc', 'USDC', ${String(amount)}, ${String(amount)}, 'credited', ${d.idempotencyKey}, ${at})`;
  return entryId;
}

async function payout(amount: bigint, serial: string): Promise<string> {
  const id = newId();
  const quoteId = newId();
  await t.owner`insert into payout_quotes (id, user_id, bank_account_id, amount_usd, fee_bps, fee_usd, provider_rate, effective_rate, ngn_gross_kobo, fee_ngn_kobo, ngn_net_kobo, expires_at, provider_expires_at, fee_version, risk_version, limits_version, created_at)
    values (${quoteId}, ${ADA}, ${bankId}, ${String(amount)}, 80, 0, '1500', '1500.00', 1, 0, 1, ${NOW}, ${NOW}, 1, 1, 1, ${NOW})`;
  await t.owner`insert into payouts (id, user_id, serial, quote_id, bank_account_id, bank_label, amount_usd, fee_usd, fee_bps,
      ngn_net_kobo, effective_rate, funding_mode, state, fee_version, risk_version, limits_version, created_at, updated_at, completed_at)
    values (${id}, ${ADA}, ${serial}, ${quoteId}, ${bankId}, 'GTBank 6789', ${String(amount)}, 0, 80,
      100, '1500.00', 'deposit_address', 'completed', 1, 1, 1, ${NOW}, ${NOW}, ${NOW})`;
  return id;
}

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name, wallet_status, tier, created_at) values (${ADA}, 'ada', 'Ada Obi', 'ready', 2, ${new Date("2026-12-01T00:00:00Z")})`;
  await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA}), ('phone', '+2348011112222', ${ADA})`;
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason) values ('risk_settings', 1, ${t.owner.json(RISK)}, '1970-01-01', 'seed', 'test')`;
  await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA OBI", verified: true, now: NOW }));
  bankId = (await t.owner<{ id: string }[]>`select id from bank_accounts`)[0]?.id ?? "";
});

describe("the overview", () => {
  it("the overview counts today's money in by Lagos day", async () => {
    const a = await caller("operations");
    // Lagos (UTC+1) midnight is 23:00 UTC the day before: 23:30 UTC on the 9th is already the 10th in Lagos.
    // Counted by when each was credited (its journal entry), not when the deposit was first seen.
    await deposit(5n * M, new Date("2026-12-09T22:00:00Z"), new Date("2026-12-09T22:30:00Z"));
    await deposit(7n * M, new Date("2026-12-09T22:50:00Z"), new Date("2026-12-09T23:30:00Z"));
    await deposit(11n * M, new Date("2026-12-10T09:58:00Z"), new Date("2026-12-10T09:59:00Z"));
    await t.owner`insert into users (id, username, display_name, created_at) values (${newId()}, 'late', 'Late', ${new Date("2026-12-09T23:00:00Z")}), (${newId()}, 'early', 'Early', ${new Date("2026-12-09T22:59:59Z")})`;
    const o = await readOverview(deps(), a);
    expect(o).toMatchObject({ kind: "ok", value: { moneyInToday: String(18n * M), users: { total: 3, today: 1 } } });
  });

  it("held is null before the first run", async () => {
    const a = await caller("read_only");
    const o = await readOverview(deps(), a);
    if (o.kind !== "ok") throw new Error("overview");
    expect(o.value.held).toBeNull();
    expect(o.value.recon).toEqual({ critical: 0, warn: 0, info: 0, oldest: { critical: null, warn: null, info: null } });
    expect(o.value.loops.every((l) => !l.ok && l.lastAt === null)).toBe(true);
  });

  it("held shows the last run's ledger and chain totals", async () => {
    const a = await caller("read_only");
    const at = (m: number) => new Date(NOW.getTime() - m * 60_000);
    const runs: Array<[string, number, "completed" | "partial" | "failed", number, bigint | null, bigint | null]> = [
      ["REC-1210-0900", 60, "completed", 0, 100n * M, 100n * M],
      ["REC-1210-0930", 30, "partial", 1, 250n * M, 249n * M],
      ["REC-1210-0945", 15, "failed", 0, null, null],
    ];
    for (const [label, m, status, unchecked, ledger, chain] of runs) {
      const id = newId();
      await t.uow.run(async (r) => {
        await r.recon.startRun({ id, label, trigger: "scheduled", requestedBy: null, startedAt: at(m), staleBefore: at(m + 15) });
        await r.recon.finishRun(id, {
          status, finishedAt: at(m - 1), blockNumber: 1n, walletsChecked: 2, walletsUnchecked: unchecked, found: 0, opened: 0,
          errorCode: status === "failed" ? "boom" : null, ledgerTotal: ledger === null ? null : usd(ledger), chainTotal: chain === null ? null : usd(chain),
        });
      });
    }
    await t.owner`insert into worker_heartbeats (name, at) values ('outbox', ${at(1)}), ('recon', ${at(60)}), ('statements', ${at(1)})`;
    const o = await readOverview(deps(), a);
    if (o.kind !== "ok") throw new Error("overview");
    expect(o.value.held).toEqual({ ledger: "250000000", chain: "249000000", asOf: at(29).toISOString(), runLabel: "REC-1210-0930", walletsUnchecked: 1 });
    expect(o.value.loops.find((l) => l.name === "outbox")).toEqual({ name: "outbox", ok: true, lastAt: at(1).toISOString() });
    expect(o.value.loops.find((l) => l.name === "recon")).toEqual({ name: "recon", ok: false, lastAt: at(60).toISOString() });
    expect(o.value.loops.find((l) => l.name === "statements")).toEqual({ name: "statements", ok: true, lastAt: at(1).toISOString() });
  });
});

describe("the journal", () => {
  it("a journal entry's postings balance and its legs name the accounts", async () => {
    const a = await caller("support");
    const entryId = await deposit(12n * M, NOW);
    const e = await readJournalEntry(deps(), a, entryId);
    if (e.kind !== "ok") throw new Error("entry");
    const v = e.value;
    expect(v).toMatchObject({ entryId, kind: "deposit", amount: String(12n * M), userName: "ada", providerRef: null, legs: { debits: [HOLDER], credits: [`user:${ADA}:available`] } });
    const debit = v.postings.reduce((s, p) => s + BigInt(p.debit), 0n);
    const credit = v.postings.reduce((s, p) => s + BigInt(p.credit), 0n);
    expect(debit).toBe(credit);
    expect(debit).toBe(12n * M);
    expect(v.timeline.map((x) => x.label)).toEqual(["received on chain"]);
    expect((await readJournalEntry(deps(), a, newId())).kind).toBe("rejected");
  });

  it("a payout_complete row lists every account it posts to", async () => {
    const a = await caller("read_only");
    const payoutId = await payout(50n * M, "STL-4Q7K-2291");
    await post(payoutReserveEntry({ payoutId, userId: ADA, amount: usd(50n * M) }));
    await post(payoutCompleteEntry({ payoutId, userId: ADA, holderKey: HOLDER, amount: usd(50n * M), feeUsd: usd(400_000n) }));
    const page = await readJournal(deps(), a, { tab: "cashout" });
    if (page.kind !== "ok") throw new Error("journal");
    const row = page.value.items.find((x) => x.kind === "payout_complete");
    expect(row?.serial).toBe("STL-4Q7K-2291");
    expect(row?.amount).toBe(String(50n * M + 400_000n));
    expect([...(row?.legs.debits ?? [])].sort()).toEqual([settleFeeWallet(), userReserved(ADA)].sort());
    expect([...(row?.legs.credits ?? [])].sort()).toEqual([HOLDER, settleFees()].sort());
  });
});

describe("search", () => {
  it("search finds a payout by serial or id", async () => {
    const a = await caller("support");
    const id = await payout(3n * M, "STL-ABCD-1234");
    for (const q of ["STL-ABCD-1234", "stl-abcd-1234", id]) {
      const s = await readSearch(deps(), a, q);
      if (s.kind !== "ok") throw new Error("search");
      expect(s.value.payouts.map((p) => [p.id, p.serial, p.userName])).toEqual([[id, "STL-ABCD-1234", "ada"]]);
    }
  });
});

describe("compliance cases", () => {
  it("a not_me case read audits case:read", async () => {
    const a = await caller("operations");
    const changeId = newId();
    const at = new Date(NOW.getTime() - 2 * DAY);
    await t.adminUow.run(async (r) => {
      await r.recovery.insertContactChange({
        id: changeId, userId: ADA, attemptId: newId(), oldContacts: [{ kind: "email", value: "ada@example.com" }], newContact: { kind: "email", value: "thief@new.example" },
        notMeTokenSha256: createHash("sha256").update(notMeToken("secret-0123456789abcdef0123456789", changeId)).digest("hex"),
        notMeExpiresAt: new Date(at.getTime() + 30 * DAY), holdUntil: new Date(at.getTime() + DAY), createdAt: at,
      });
    });
    const caseId = newId();
    await t.adminUow.run((r) => r.compliance.openCase({ id: caseId, userId: ADA, kind: "not_me", subjectId: changeId, openedAt: NOW }));

    const read = await readCase(deps(), a, caseId);
    if (read.kind !== "ok") throw new Error("case");
    expect(read.value.chainLines?.length).toBeGreaterThan(0);
    const text = JSON.stringify(read.value);
    expect(text).not.toContain("thief@new.example");
    expect(text).not.toContain("ada@example.com");
    expect(text).toContain("t···@new.example");
    expect(read.value.heldRecoveries).toEqual([]);
    const rows = await t.owner<Record<string, unknown>[]>`select actor, action, subject_id, admin_id, category, target, request_id, auth from ops_audit`;
    expect(rows).toEqual([{ actor: `admin:${a.adminId}`, action: "case:read", subject_id: caseId, admin_id: a.adminId, category: "CASE", target: caseId, request_id: "req-operations", auth: "passkey:platform" }]);
  });

  it("support sees the cases list but no decide action in the view's actions", async () => {
    const support = await caller("support");
    const ops = await caller("operations");
    await t.adminUow.run((r) => r.compliance.openCase({ id: newId(), userId: ADA, kind: "receive_over_threshold", subjectId: "2026-12-10", openedAt: NOW }));
    const s = await readCases(deps(), support, {});
    const o = await readCases(deps(), ops, {});
    if (s.kind !== "ok" || o.kind !== "ok") throw new Error("cases");
    expect(s.value.items.map((c) => [c.kind, c.userName])).toEqual([["receive_over_threshold", "ada"]]);
    expect(s.value.actions).not.toContain("cases.decide");
    expect(o.value.actions).toContain("cases.decide");
    // A case with nothing sealed to open is not audited.
    expect(await t.owner`select 1 from ops_audit`).toEqual([]);
  });
});

describe("search by contact", () => {
  it("a local-format phone number finds the user by the normalised number and is never echoed", async () => {
    const a = await caller("support");
    for (const q of ["08011112222", "0801 111 2222", "+234 801 111 2222"]) {
      const s = await readSearch(deps(), a, q);
      if (s.kind !== "ok") throw new Error("search");
      expect(s.value.users.map((u) => u.username)).toEqual(["ada"]);
      const text = JSON.stringify(s.value);
      expect(text).not.toContain("2222");
      expect(text).not.toContain("0801");
    }
  });
});

/** A document check for Ada's recovery, with its attempt at `contact` via Ada's bank account. */
async function recoveryDocument(): Promise<string> {
  const checkId = newId();
  const attemptId = newId();
  await t.adminUow.run(async (r) => {
    await r.compliance.insertCheck({ id: checkId, userId: ADA, purpose: "recovery", kind: "document", number: null, providerRef: `doc_${checkId}:review`, status: "review", createdAt: NOW, decidedAt: null, pairCheckId: null, confirmVerdict: null });
    await r.recovery.insertAttempt({ id: attemptId, tokenSha256: "d".repeat(64), expiresAt: new Date(NOW.getTime() + 1800_000), createdAt: NOW });
    await r.recovery.advanceAttempt(attemptId, "bank", { step: "identity", userId: ADA, bankAccountId: bankId, bank: { bankCode: "058", accountNumber: "0123456789" }, documentCheckId: checkId });
  });
  return checkId;
}

describe("document cases", () => {
  it("a document_review case read audits case:read once and shows nothing in full", async () => {
    const a = await caller("operations");
    const checkId = await recoveryDocument();
    const caseId = newId();
    await t.adminUow.run((r) => r.compliance.openCase({ id: caseId, userId: ADA, kind: "document_review", subjectId: checkId, openedAt: NOW }));

    const read = await readCase(deps(), a, caseId);
    if (read.kind !== "ok") throw new Error("case");
    expect(read.value.documentEvidence?.length).toBeGreaterThan(2);
    const text = JSON.stringify(read.value);
    for (const full of ["ada@example.com", "+2348011112222", "08011112222", "0123456789"]) expect(text).not.toContain(full);
    expect(text).toContain("···6789");
    const rows = await t.owner<Record<string, unknown>[]>`select action, subject_id, admin_id, category, target from ops_audit`;
    expect(rows).toEqual([{ action: "case:read", subject_id: caseId, admin_id: a.adminId, category: "CASE", target: caseId }]);
  });

  it("a document_review case whose check is gone opens nothing and writes no audit row", async () => {
    const a = await caller("operations");
    const caseId = newId();
    await t.adminUow.run((r) => r.compliance.openCase({ id: caseId, userId: ADA, kind: "document_review", subjectId: newId(), openedAt: NOW }));
    const read = await readCase(deps(), a, caseId);
    if (read.kind !== "ok") throw new Error("case");
    expect(read.value.documentEvidence).toBeUndefined();
    expect(await t.owner`select 1 from ops_audit`).toEqual([]);
  });
});

describe("pages", () => {
  it("the cases list is capped at a page and pages on with a cursor", async () => {
    const a = await caller("read_only");
    const n = READ_LIMITS.page + 1;
    for (let i = 0; i < n; i++) {
      await t.adminUow.run((r) => r.compliance.openCase({ id: newId(), userId: ADA, kind: "receive_over_threshold", subjectId: `case-${String(i).padStart(3, "0")}`, openedAt: new Date(NOW.getTime() + i * 1000) }));
    }
    const p1 = await readCases(deps(), a, {});
    if (p1.kind !== "ok") throw new Error("cases");
    expect(p1.value.items).toHaveLength(READ_LIMITS.page);
    expect(p1.value.items[0]?.subjectId).toBe("case-000");
    expect(p1.value.nextCursor).not.toBeNull();
    const p2 = await readCases(deps(), a, { cursor: p1.value.nextCursor ?? "" });
    if (p2.kind !== "ok") throw new Error("cases");
    expect(p2.value.items.map((c) => c.subjectId)).toEqual([`case-${String(n - 1).padStart(3, "0")}`]);
    expect(p2.value.nextCursor).toBeNull();
    expect((await readCases(deps(), a, { cursor: "nope" })).kind).toBe("rejected");
  });

  it("a user's open cases are theirs alone", async () => {
    const a = await caller("read_only");
    const other = newId();
    await t.owner`insert into users (id, username, display_name) values (${other}, 'eve', 'Eve')`;
    await t.adminUow.run(async (r) => {
      await r.compliance.openCase({ id: newId(), userId: ADA, kind: "receive_over_threshold", subjectId: "2026-12-09", openedAt: NOW });
      await r.compliance.openCase({ id: newId(), userId: other, kind: "receive_over_threshold", subjectId: "2026-12-10", openedAt: NOW });
    });
    const u = await readUser(deps(), a, "ada");
    if (u.kind !== "ok") throw new Error("user");
    expect(u.value.openCases.map((c) => c.kind)).toEqual(["receive_over_threshold"]);
    expect(u.value.openCases).toHaveLength(1);
  });

  it("adjustments page with a cursor and a reversal's legs negate the original's", async () => {
    const a = await caller("operations");
    const first = newId();
    await t.adminUow.run(async (r) => {
      await r.adjustments.propose({ id: first, spec: { template: "credit_user", userId: ADA, holderKey: HOLDER, amount: usd(2n * M) }, reason: "missed deposit", proposedBy: a.adminId, proposedAt: NOW });
      await r.adjustments.propose({ id: newId(), spec: { template: "reverse", of: first, amount: usd(2n * M) }, reason: "posted twice", proposedBy: a.adminId, proposedAt: new Date(NOW.getTime() + 1000) });
    });
    const all = await readAdjustments(deps(), a, {});
    if (all.kind !== "ok") throw new Error("adjustments");
    expect(all.value.items.map((x) => x.template)).toEqual(["reverse", "credit_user"]);
    const [rev, orig] = all.value.items;
    expect(rev?.legs).toEqual({ debits: orig?.legs.credits, credits: orig?.legs.debits });
    expect(all.value.nextCursor).toBeNull();
    // A full page has a cursor that continues after its last row.
    for (let i = 0; i < READ_LIMITS.page - 1; i++) {
      await t.adminUow.run((r) =>
        r.adjustments.propose({ id: newId(), spec: { template: "credit_user", userId: ADA, holderKey: HOLDER, amount: usd(M) }, reason: "missed deposit", proposedBy: a.adminId, proposedAt: new Date(NOW.getTime() + (i + 2) * 1000) }),
      );
    }
    const p1 = await readAdjustments(deps(), a, {});
    if (p1.kind !== "ok") throw new Error("adjustments");
    expect(p1.value.items).toHaveLength(READ_LIMITS.page);
    const p2 = await readAdjustments(deps(), a, { cursor: p1.value.nextCursor ?? "" });
    if (p2.kind !== "ok") throw new Error("adjustments");
    expect(p2.value.items.map((x) => x.serial)).toEqual(["ADJ-1001"]);
    expect(p2.value.nextCursor).toBeNull();
  });

  it("discrepancies page with a cursor", async () => {
    const a = await caller("read_only");
    const runId = newId();
    await t.uow.run((r) => r.recon.startRun({ id: runId, label: "REC-1210-0900", trigger: "scheduled", requestedBy: null, startedAt: NOW, staleBefore: new Date(NOW.getTime() - 900_000) }));
    for (let i = 0; i <= READ_LIMITS.page; i++) {
      await t.uow.run((r) =>
        r.recon.openOrUpdateCase({ kind: "wallet_shortfall", subjectKey: `wallet:${i}`, userId: ADA, severity: "critical", amount: 1n, ledger: 2n, chain: 1n, runId, at: new Date(NOW.getTime() + i * 1000) }),
      );
    }
    const p1 = await readReconCases(deps(), a, {});
    if (p1.kind !== "ok") throw new Error("recon");
    expect(p1.value.items).toHaveLength(READ_LIMITS.page);
    expect(p1.value.items[0]?.subjectKey).toBe(`wallet:${READ_LIMITS.page}`);
    const p2 = await readReconCases(deps(), a, { cursor: p1.value.nextCursor ?? "" });
    if (p2.kind !== "ok") throw new Error("recon");
    expect(p2.value.items.map((c) => c.subjectKey)).toEqual(["wallet:0"]);
    expect(p2.value.nextCursor).toBeNull();
  });
});

describe("a surplus case's suspense", () => {
  it("shows what the case holds in suspense, from its own adjustments, and when its surplus may be reversed", async () => {
    const maker = await caller("operations");
    const checker = await caller("owner");
    const other = holder("fake", "acc2", "USDC");
    await t.uow.run(async (r) => {
      for (const h of [HOLDER, other]) await r.ledger.ensureAccount(h, "holder");
      await r.ledger.ensureAccount(userAvailable(ADA), "user_available");
    });
    const runId = newId();
    const opened = await t.uow.run(async (r) => {
      await r.recon.startRun({ id: runId, label: "REC-1210-0900", trigger: "scheduled", requestedBy: null, startedAt: NOW, staleBefore: new Date(NOW.getTime() - 900_000) });
      const surplus = await r.recon.openOrUpdateCase({ kind: "wallet_surplus", subjectKey: HOLDER, userId: ADA, severity: "warn", amount: 5n * M, ledger: 0n, chain: 5n * M, runId, at: NOW });
      const surplus2 = await r.recon.openOrUpdateCase({ kind: "wallet_surplus", subjectKey: other, userId: ADA, severity: "warn", amount: 7n * M, ledger: 0n, chain: 7n * M, runId, at: NOW });
      const short = await r.recon.openOrUpdateCase({ kind: "wallet_shortfall", subjectKey: other, userId: ADA, severity: "critical", amount: M, ledger: 2n * M, chain: M, runId, at: NOW });
      return { surplus: surplus.serial, surplus2: surplus2.serial, short: short.serial };
    });
    const adeps = { uow: t.adminUow, clock: new FixedClock(NOW) };
    // Adjustments need sudo; the reads do not.
    const sudo = (a: AdminCaller): AdminCaller => ({ ...a, sudoUntil: new Date(NOW.getTime() + 300_000) });
    const posted = async (spec: AdjustmentSpec, reconCaseSerial: string) => {
      const p = await proposeAdjustment(adeps, sudo(maker), { spec, reason: "missed deposit", reconCaseSerial });
      if (p.kind !== "ok") throw new Error(JSON.stringify(p));
      const d = await decideAdjustment(adeps, sudo(checker), { serial: p.value.serial, decision: "approve", note: "checked" });
      if (d.kind !== "ok") throw new Error(JSON.stringify(d));
      return p.value.serial;
    };
    const view = async (serial: string) => {
      const v = await readReconCase(deps(), maker, serial);
      if (v.kind !== "ok") throw new Error("case");
      return v.value;
    };

    expect((await view(opened.surplus)).suspenseHeld).toBe("0");
    expect((await view(opened.short)).suspenseHeld).toBeNull();
    const parked = await posted({ template: "holder_surplus", holderKey: HOLDER, amount: usd(5n * M) }, opened.surplus);
    const parked2 = await posted({ template: "holder_surplus", holderKey: other, amount: usd(7n * M) }, opened.surplus2);
    expect(await view(opened.surplus)).toMatchObject({ suspenseHeld: String(5n * M), heldSurplus: parked, reversibleSurplus: parked });
    // Each posting with its own amount, as the drawer's journal shows it.
    const list = await readAdjustments(deps(), maker, {});
    if (list.kind !== "ok") throw new Error("adjustments");
    expect(list.value.items[0]?.postings).toEqual([
      { account: other, amount: String(7n * M) },
      { account: "settle:suspense", amount: String(-7n * M) },
    ]);
    // A move linked to the case takes its money out; the other case's is untouched.
    await posted({ template: "suspense_to_user", userId: ADA, amount: usd(2n * M) }, opened.surplus);
    expect(await view(opened.surplus)).toMatchObject({ suspenseHeld: String(3n * M), heldSurplus: parked, reversibleSurplus: null });
    expect((await view(opened.surplus2)).suspenseHeld).toBe(String(7n * M));
    // After a partial move the surplus can no longer be reversed: the drawer says why.
    const after = await readAdjustments(deps(), maker, {});
    if (after.kind !== "ok") throw new Error("adjustments");
    const blocked = (serial: string) => after.value.items.find((x) => x.serial === serial)?.reverseBlocked;
    expect(blocked(parked)).toContain(`${opened.surplus} holds only $3.00 there`);
    expect(blocked(parked2)).toBeNull();
  });
});

describe("an adjustment's live reversal", () => {
  it("names a proposed or approved reversal, and none once it is rejected", async () => {
    const sudo = (a: AdminCaller): AdminCaller => ({ ...a, sudoUntil: new Date(NOW.getTime() + 300_000) });
    const maker = sudo(await caller("operations"));
    const checker = sudo(await caller("owner"));
    await t.uow.run(async (r) => {
      await r.ledger.ensureAccount(HOLDER, "holder");
      await r.ledger.ensureAccount(userAvailable(ADA), "user_available");
    });
    const adeps = { uow: t.adminUow, clock: new FixedClock(NOW) };
    const propose = async (spec: AdjustmentSpec | { template: "reverse"; of: string }) => {
      const p = await proposeAdjustment(adeps, maker, { spec, reason: "missed deposit" });
      if (p.kind !== "ok") throw new Error(JSON.stringify(p));
      return p.value.serial;
    };
    const decide = async (serial: string, decision: "approve" | "reject") => {
      const d = await decideAdjustment(adeps, checker, { serial, decision, note: "checked" });
      if (d.kind !== "ok") throw new Error(JSON.stringify(d));
    };
    const liveOf = async (serial: string) => {
      const l = await readAdjustments(deps(), maker, {});
      if (l.kind !== "ok") throw new Error("adjustments");
      return l.value.items.find((x) => x.serial === serial)?.liveReversal;
    };
    const original = await propose({ template: "credit_user", userId: ADA, holderKey: HOLDER, amount: usd(5n * M) });
    await decide(original, "approve");
    expect(await liveOf(original)).toBeNull();
    const first = await propose({ template: "reverse", of: original });
    expect(await liveOf(original)).toBe(first);
    expect(await liveOf(first)).toBeNull();
    await decide(first, "reject");
    expect(await liveOf(original)).toBeNull();
    const second = await propose({ template: "reverse", of: original });
    await decide(second, "approve");
    expect(await liveOf(original)).toBe(second);
  });
});

describe("actions follow state", () => {
  it("a user's actions follow freeze, lockout and wallet state", async () => {
    const owner = await caller("owner");
    const u1 = await readUser(deps(), owner, "ada");
    if (u1.kind !== "ok") throw new Error("user");
    expect(u1.value.codeLockout).toBe(false);
    expect(u1.value.actions).toContain("users.freeze");
    for (const p of ["users.unfreeze", "contacts.confirm", "codes.unlock", "wallet.reprovision"]) expect(u1.value.actions).not.toContain(p);

    await t.owner`update users set frozen_at = ${NOW}, wallet_status = 'pending' where id = ${ADA}`;
    const at = new Date(NOW.getTime() - 60_000);
    await t.owner`insert into rate_events (bucket, at) values ('code:contact:email:ada@example.com', ${at}), ('code:contact:email:ada@example.com', ${at}), ('code:contact:email:ada@example.com', ${at})`;
    const u2 = await readUser(deps(), owner, "ada");
    if (u2.kind !== "ok") throw new Error("user");
    expect(u2.value.codeLockout).toBe(true);
    expect(u2.value.actions).not.toContain("users.freeze");
    for (const p of ["users.unfreeze", "contacts.confirm", "codes.unlock", "wallet.reprovision"]) expect(u2.value.actions).toContain(p);
  });

  it("a recovery's spent code requests are a lockout too", async () => {
    const a = await caller("support");
    const attemptId = newId();
    await t.adminUow.run(async (r) => {
      await r.recovery.insertAttempt({ id: attemptId, tokenSha256: "e".repeat(64), expiresAt: new Date(NOW.getTime() + 1800_000), createdAt: NOW });
      await r.recovery.advanceAttempt(attemptId, "bank", { step: "identity", userId: ADA });
    });
    const at = new Date(NOW.getTime() - 60_000);
    const bucket = `recovery:code:${attemptId}`;
    await t.owner`insert into rate_events (bucket, at) values (${bucket}, ${at}), (${bucket}, ${at}), (${bucket}, ${at})`;
    const u = await readUser(deps(), a, "ada");
    if (u.kind !== "ok") throw new Error("user");
    expect(u.value.codeLockout).toBe(true);
    expect(u.value.actions).toContain("codes.unlock");
  });

  it("a case offers the actions its kind takes", async () => {
    const owner = await caller("owner");
    const notMe = newId();
    const daily = newId();
    await t.adminUow.run(async (r) => {
      await r.compliance.openCase({ id: notMe, userId: ADA, kind: "not_me", subjectId: newId(), openedAt: NOW });
      await r.compliance.openCase({ id: daily, userId: ADA, kind: "receive_over_threshold", subjectId: "2026-12-10", openedAt: NOW });
    });
    const n = await readCase(deps(), owner, notMe);
    const d = await readCase(deps(), owner, daily);
    if (n.kind !== "ok" || d.kind !== "ok") throw new Error("case");
    expect([...n.value.actions].sort()).toEqual(["cases.decide", "contacts.confirm", "pii.reveal", "users.unfreeze"]);
    expect(d.value.actions).toEqual(["cases.decide"]);
    const list = await readCases(deps(), owner, {});
    if (list.kind !== "ok") throw new Error("cases");
    expect(list.value.actions).toEqual(["cases.decide"]);
  });
});
