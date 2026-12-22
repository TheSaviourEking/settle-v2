import { newId, usd } from "@settle/contracts";
import { adjustmentEntry, holder, userAvailable, type AdjustmentSpec } from "@settle/domain";
import type { Repos } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../db.js";
import { createUnitOfWork } from "../uow.js";
import { testCipher, useTestDb } from "../test/index.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const MAKER = "0192f0a0-0000-7000-8000-0000000000a1";
const CHECKER = "0192f0a0-0000-7000-8000-0000000000a2";
const NOW = new Date("2026-12-10T10:00:00Z");
const HOLDER = holder("fake", "acc1", "USDC");
const credit: AdjustmentSpec = { template: "credit_user", userId: ADA, holderKey: HOLDER, amount: usd(75_000_000n) };

async function dbError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const cause = (e as { cause?: { message?: string; constraint_name?: string } }).cause;
    return `${cause?.message ?? (e as Error).message} [${cause?.constraint_name ?? ""}]`;
  }
  return "no error";
}

/** The admin grants on adjustments arrive with Task 11: until then the owner writes them. */
async function asOwner<T>(fn: (r: Repos) => Promise<T>): Promise<T> {
  const ownerDb = createDb(t.ownerUrl, { max: 1 });
  try {
    const silent = { info: () => {}, warn: () => {}, error: () => {}, child: () => silent };
    return await createUnitOfWork(ownerDb, { cipher: testCipher(), log: silent }).run(fn);
  } finally {
    await ownerDb.$client.end();
  }
}

const propose = (spec: AdjustmentSpec = credit, id = newId()) =>
  asOwner((r) => r.adjustments.propose({ id, spec, reason: "missed deposit", proposedBy: MAKER, proposedAt: NOW }));

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada')`;
  await t.uow.run(async (r) => {
    await r.ledger.ensureAccount(HOLDER, "holder");
    await r.ledger.ensureAccount(userAvailable(ADA), "user_available");
  });
});

describe("adjustments", () => {
  it("proposes with a serial and reads it back by id or serial", async () => {
    const a = await propose();
    expect(a.serial).toBe("ADJ-1001");
    const byId = await t.uow.run((r) => r.adjustments.get(a.id));
    expect(byId).toMatchObject({ id: a.id, serial: "ADJ-1001", template: "credit_user", spec: credit, amount: 75_000_000n, userId: ADA, status: "proposed", proposedBy: MAKER, proposedAt: NOW, entryId: null });
    expect(await t.uow.run((r) => r.adjustments.get("ADJ-1001"))).toEqual(byId);
    expect(await t.uow.run((r) => r.adjustments.get("ADJ-9"))).toBeNull();
    expect((await t.uow.run((r) => r.adjustments.list({ status: "proposed" }))).map((x) => x.serial)).toEqual(["ADJ-1001"]);
    expect(await asOwner((r) => r.adjustments.forUpdate("ADJ-1001"))).toEqual(byId);
  });

  it("the database refuses an approval or rejection decided by the maker", async () => {
    const a = await propose();
    expect(await dbError(asOwner((r) => r.adjustments.decide(a.id, { status: "approved", by: MAKER, at: NOW, note: "ok" })))).toMatch(/adjustments_maker_not_checker/);
    expect(await dbError(asOwner((r) => r.adjustments.decide(a.id, { status: "rejected", by: MAKER, at: NOW, note: "no" })))).toMatch(/adjustments_maker_not_checker/);
    // Approving or rejecting needs a checker at all.
    expect(await dbError(t.owner`update adjustments set status = 'approved', decided_at = now() where id = ${a.id}`)).toMatch(/check constraint/);
    expect((await t.uow.run((r) => r.adjustments.get(a.id)))?.status).toBe("proposed");
  });

  it("the maker can cancel their own proposal, and an expiry with decided_by null passes", async () => {
    const a = await propose();
    expect(await asOwner((r) => r.adjustments.decide(a.id, { status: "cancelled", by: MAKER, at: NOW, note: "typo" }))).toBe(true);
    const b = await propose();
    expect(await asOwner((r) => r.adjustments.decide(b.id, { status: "cancelled", by: null, at: NOW, note: "expired" }))).toBe(true);
    expect(await t.uow.run((r) => r.adjustments.get(b.id))).toMatchObject({ status: "cancelled", decidedBy: null, decidedAt: NOW, decisionNote: "expired" });
    // Only from proposed.
    expect(await asOwner((r) => r.adjustments.decide(a.id, { status: "approved", by: CHECKER, at: NOW, note: "late" }))).toBe(false);
    expect(await dbError(t.owner`update adjustments set status = 'proposed', decided_at = null, decided_by = null where id = ${a.id}`)).toMatch(/only from proposed/);
  });

  it("setEntry sets entry_id once on an approved row and refuses a proposed one", async () => {
    const a = await propose();
    expect(await asOwner((r) => r.adjustments.setEntry(a.id, newId()))).toBe(false);
    expect(await asOwner((r) => r.adjustments.decide(a.id, { status: "approved", by: CHECKER, at: NOW, note: "ok" }))).toBe(true);
    const { entryId } = await t.uow.run((r) => r.ledger.post(adjustmentEntry(credit, a.id)));
    expect(await asOwner((r) => r.adjustments.setEntry(a.id, entryId))).toBe(true);
    expect(await asOwner((r) => r.adjustments.setEntry(a.id, entryId))).toBe(false);
    expect(await t.uow.run((r) => r.adjustments.get(a.id))).toMatchObject({ status: "approved", decidedBy: CHECKER, entryId });
    expect(await dbError(t.owner`update adjustments set entry_id = null where id = ${a.id}`)).toMatch(/entry_id/);
  });

  it("an adjustment journal entry without an approved row is refused, even for the owner", async () => {
    const orphan = newId();
    expect(await dbError(t.uow.run((r) => r.ledger.post(adjustmentEntry(credit, orphan))))).toMatch(/approved adjustment/);
    expect(await dbError(asOwner((r) => r.ledger.post(adjustmentEntry(credit, orphan))))).toMatch(/approved adjustment/);
    const a = await propose();
    expect(await dbError(asOwner((r) => r.ledger.post(adjustmentEntry(credit, a.id))))).toMatch(/approved adjustment/);
    // Nor can another kind take an adjustment's key, or an adjustment use another key.
    expect(await dbError(t.owner`insert into journal_entries (id, kind, idempotency_key, cause) values (${newId()}, 'deposit', ${`adjustment:${a.id}`}, '{}')`)).toMatch(/approved adjustment/);
    expect(await dbError(t.owner`insert into journal_entries (id, kind, idempotency_key, cause) values (${newId()}, 'adjustment', 'adj:1', '{}')`)).toMatch(/approved adjustment/);
    expect((await t.owner`select count(*)::int as n from journal_entries`)[0]?.["n"]).toBe(0);
  });

  it("an approved adjustment's entry posts", async () => {
    const a = await propose();
    await asOwner((r) => r.adjustments.decide(a.id, { status: "approved", by: CHECKER, at: NOW, note: "ok" }));
    const res = await t.uow.run((r) => r.ledger.post(adjustmentEntry(credit, a.id)));
    expect(res.created).toBe(true);
    expect(await t.uow.run((r) => r.ledger.balance(userAvailable(ADA)))).toBe(75_000_000n);
    // A replay is idempotent.
    expect((await t.uow.run((r) => r.ledger.post(adjustmentEntry(credit, a.id)))).created).toBe(false);
  });

  it("an adjustment's spec and amount cannot change", async () => {
    const a = await propose();
    expect(await dbError(t.owner`update adjustments set amount = 1 where id = ${a.id}`)).toMatch(/immutable/);
    expect(await dbError(t.owner`update adjustments set spec = '{"template":"credit_user","amount":"1"}' where id = ${a.id}`)).toMatch(/immutable/);
    expect(await dbError(t.owner`update adjustments set proposed_by = ${CHECKER} where id = ${a.id}`)).toMatch(/immutable/);
    // The stored spec states the same template and amount as the row.
    expect(await dbError(t.owner`insert into adjustments (id, template, spec, amount, reason, proposed_by, proposed_at)
      values (${newId()}, 'fee_wallet_sweep', '{"template":"fee_wallet_sweep","amount":"6"}', 5, 'r', ${MAKER}, now())`)).toMatch(/check constraint/);
  });

  it("setEntry refuses another adjustment's entry", async () => {
    const credit2: AdjustmentSpec = { ...credit, amount: usd(1_000_000n) };
    const a = await propose();
    const b = await propose(credit2);
    for (const x of [a, b]) await asOwner((r) => r.adjustments.decide(x.id, { status: "approved", by: CHECKER, at: NOW, note: "ok" }));
    const { entryId: bEntry } = await t.uow.run((r) => r.ledger.post(adjustmentEntry(credit2, b.id)));
    expect(await dbError(asOwner((r) => r.adjustments.setEntry(a.id, bEntry)))).toMatch(/own entry/);
    expect((await t.uow.run((r) => r.adjustments.get(a.id)))?.entryId).toBeNull();
  });

  it("an adjustment inserts only as proposed, undecided and unposted", async () => {
    const ins = (cols: string, vals: string) =>
      t.owner.unsafe(`insert into adjustments (id, template, spec, amount, reason, proposed_by, proposed_at, ${cols})
        values ('${newId()}', 'fee_wallet_sweep', '{"template":"fee_wallet_sweep","amount":"5"}', 5, 'r', '${MAKER}', now(), ${vals})`);
    expect(await dbError(ins("status, decided_by, decided_at", `'approved', '${CHECKER}', now()`))).toMatch(/proposed/);
    expect(await dbError(ins("decision_note", "'x'"))).toMatch(/proposed/);
    expect(await dbError(ins("status, decided_at", "'cancelled', now()"))).toMatch(/proposed/);
    expect((await t.owner`select count(*)::int as n from adjustments`)[0]?.["n"]).toBe(0);
  });

  it("one live reversal at a time", async () => {
    const a = await propose();
    await asOwner((r) => r.adjustments.decide(a.id, { status: "approved", by: CHECKER, at: NOW, note: "ok" }));
    const rev = await asOwner((r) =>
      r.adjustments.propose({ id: newId(), spec: { template: "reverse", of: a.id, amount: usd(75_000_000n) }, userId: ADA, reason: "wrong user", proposedBy: MAKER, proposedAt: NOW }),
    );
    expect(await t.uow.run((r) => r.adjustments.get(rev.id))).toMatchObject({ template: "reverse", reversesId: a.id, userId: ADA });
    expect((await t.uow.run((r) => r.adjustments.liveReversalOf(a.id)))?.id).toBe(rev.id);
    expect(await t.uow.run((r) => r.adjustments.liveReversalOf(rev.id))).toBeNull();
    expect(await dbError(asOwner((r) =>
      r.adjustments.propose({ id: newId(), spec: { template: "reverse", of: a.id, amount: usd(75_000_000n) }, reason: "again", proposedBy: MAKER, proposedAt: NOW }),
    ))).toMatch(/adjustments_one_live_reversal/);
  });
});
