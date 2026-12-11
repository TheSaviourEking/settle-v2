import { newId, usd, type AccountKind, type AdminRole, type JournalDraft } from "@settle/contracts";
import { depositEntry, holder, payoutCompleteEntry, payoutReserveEntry, settleFees, settleFeeWallet, userReserved } from "@settle/domain";
import { FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { notMeToken } from "../compliance/notices.js";
import type { AdminCaller } from "./auth.js";
import { readCase, readCases, readJournal, readJournalEntry, readOverview, readSearch, type ReadDeps } from "./reads.js";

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

let txN = 0;
async function deposit(amount: bigint, at: Date): Promise<string> {
  const txHash = `0x${(++txN).toString(16).padStart(64, "0")}`;
  const d = depositEntry({ userId: ADA, provider: "fake", providerAccountId: "acc1", asset: "USDC", chain: "base", txHash, logIndex: 0, amount: usd(amount) });
  const entryId = await post(d);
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
    await deposit(5n * M, new Date("2026-12-09T22:30:00Z"));
    await deposit(7n * M, new Date("2026-12-09T23:30:00Z"));
    await deposit(11n * M, new Date("2026-12-10T09:59:00Z"));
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
    await t.owner`insert into worker_heartbeats (name, at) values ('outbox', ${at(1)}), ('recon', ${at(60)})`;
    const o = await readOverview(deps(), a);
    if (o.kind !== "ok") throw new Error("overview");
    expect(o.value.held).toEqual({ ledger: "250000000", chain: "249000000", asOf: at(29).toISOString(), runLabel: "REC-1210-0930", walletsUnchecked: 1 });
    expect(o.value.loops.find((l) => l.name === "outbox")).toEqual({ name: "outbox", ok: true, lastAt: at(1).toISOString() });
    expect(o.value.loops.find((l) => l.name === "recon")).toEqual({ name: "recon", ok: false, lastAt: at(60).toISOString() });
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
