import { newId, usd, type AdminRole, type Outcome, type Usd } from "@settle/contracts";
import { holder, transferReserveEntry, userAvailable, userReserved, type AdjustmentSpec } from "@settle/domain";
import { FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { Repos, UnitOfWork } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import type { AdminCaller } from "../admin/auth.js";
import { resolveReconCase } from "../admin/userActions.js";
import { cancelAdjustment, decideAdjustment, proposeAdjustment } from "./adjustments.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const MAKER = "0192f0a0-0000-7000-8000-0000000000a1";
const CHECKER = "0192f0a0-0000-7000-8000-0000000000a2";
const BOSS = "0192f0a0-0000-7000-8000-0000000000a3";
const DEMOTED = "0192f0a0-0000-7000-8000-0000000000a4";
const NOW = new Date("2026-12-10T10:00:00Z");
const MIN = 60_000;
const DAY = 86_400_000;
const HOLDER = holder("fake", "acct-ada", "USDC");
const $ = (dollars: number): Usd => usd(BigInt(Math.round(dollars * 1_000_000)));
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };

/** A session with sudo until long after any test's clock. */
const actor = (adminId: string, role: AdminRole, sessionId = `session-${adminId.slice(-2)}`): AdminCaller => ({
  adminId,
  role,
  name: `admin ${adminId.slice(-2)}`,
  sessionId,
  requestId: `req-${adminId.slice(-2)}`,
  auth: "platform",
  sudoUntil: new Date("2100-01-01T00:00:00Z"),
});
const MAKER_A = actor(MAKER, "operations");
const CHECKER_A = actor(CHECKER, "operations");
const BOSS_A = actor(BOSS, "owner");

let clock: FixedClock;
const deps = (uow: UnitOfWork = t.adminUow) => ({ uow, clock });

const credit = (amount: Usd = $(75)): AdjustmentSpec => ({ template: "credit_user", userId: ADA, holderKey: HOLDER, amount });
const debit = (amount: Usd): AdjustmentSpec => ({ template: "debit_user", userId: ADA, holderKey: HOLDER, amount });

function value<T>(o: Outcome<T>): T {
  if (o.kind !== "ok") throw new Error(`expected ok, got ${JSON.stringify(o)}`);
  return o.value;
}
const code = (o: Outcome<unknown>) => (o.kind === "rejected" ? o.code : o.kind);

async function propose(spec: AdjustmentSpec | { template: "reverse"; of: string } = credit(), extra: { reconCaseSerial?: string } = {}, by = MAKER_A): Promise<string> {
  return value(await proposeAdjustment(deps(), by, { spec, reason: "missed deposit, see the provider statement", ...extra })).serial;
}
const approve = (serial: string, by = CHECKER_A, uow?: UnitOfWork) => decideAdjustment(deps(uow), by, { serial, decision: "approve", note: "checked the statement" });
/** Proposes and approves (by the checker): the serial. */
async function posted(spec: AdjustmentSpec | { template: "reverse"; of: string } = credit()): Promise<string> {
  const serial = await propose(spec);
  value(await approve(serial));
  return serial;
}

const row = async (serial: string) =>
  (await t.owner<{ id: string; status: string; decided_by: string | null; decision_note: string | null; decided_at: Date | null; entry_id: string | null; reverses_id: string | null }[]>`
    select id, status, decided_by, decision_note, decided_at, entry_id, reverses_id from adjustments where serial = ${serial}`)[0];
const entries = () => t.owner<{ id: string; idempotency_key: string }[]>`select id, idempotency_key from journal_entries where kind = 'adjustment' order by created_at, id`;
const postingsOf = (entryId: string) => t.owner<{ account_key: string; amount: string }[]>`select account_key, amount::text from postings where entry_id = ${entryId} order by account_key`;
const available = () => t.uow.run((r) => r.ledger.balance(userAvailable(ADA)));
const audits = () =>
  t.owner<{ action: string; subject_id: string; admin_id: string | null; category: string | null; target: string | null; after: string | null; request_id: string | null; auth: string | null }[]>`
    select action, subject_id, admin_id, category, target, after, request_id, auth from ops_audit order by at, id`;
const caseEvents = async (serial: string) =>
  (await t.owner<{ event: string; actor: string }[]>`
    select e.event, e.actor from recon_case_events e join recon_cases c on c.id = e.case_id where c.serial = ${serial} order by e.at, e.event`).map((e) => e.event);
const caseRow = async (serial: string) =>
  (await t.owner<{ status: string; adjustment_id: string | null }[]>`select status, adjustment_id from recon_cases where serial = ${serial}`)[0];

/** Opens a discrepancy case on Ada's holder, as a recon run would, then moves the clock on a minute: its serial. */
async function openCase(): Promise<string> {
  const runId = newId();
  const at = clock.now();
  const serial = await t.uow.run(async (r) => {
    await r.recon.startRun({ id: runId, label: "REC-1210-1000", trigger: "scheduled", requestedBy: null, startedAt: at, staleBefore: new Date(at.getTime() - DAY) });
    const c = await r.recon.openOrUpdateCase({ kind: "wallet_surplus", subjectKey: HOLDER, userId: ADA, severity: "warn", amount: $(75), ledger: 0n, chain: $(75), runId, at });
    return c.serial;
  });
  clock.advance(MIN);
  return serial;
}

/** A case (a surplus unless `kind` says otherwise) on another of Ada's holders: its serial. */
async function openCaseOn(holderKey: string, kind: "wallet_surplus" | "wallet_shortfall" = "wallet_surplus"): Promise<string> {
  const runId = newId();
  const at = clock.now();
  await t.uow.run((r) => r.ledger.ensureAccount(holderKey, "holder"));
  // The run openCase started is still running: one run runs at a time.
  const running = (await t.owner<{ id: string }[]>`select id from recon_runs where status = 'running'`)[0]?.id;
  const serial = await t.uow.run(async (r) => {
    if (!running) await r.recon.startRun({ id: runId, label: "REC-1210-1001", trigger: "scheduled", requestedBy: null, startedAt: at, staleBefore: new Date(at.getTime() - DAY) });
    return (await r.recon.openOrUpdateCase({ kind, subjectKey: holderKey, userId: ADA, severity: "warn", amount: $(10), ledger: 0n, chain: $(10), runId: running ?? runId, at })).serial;
  });
  clock.advance(MIN);
  return serial;
}

/** Ada spends `amount` of her available balance (a send reserved: `amount` less a one-micro buffer, plus the buffer). */
const spend = (amount: Usd) =>
  t.uow.run(async (r) => {
    await r.ledger.ensureAccount(userReserved(ADA), "user_reserved");
    await r.ledger.post(transferReserveEntry({ transferId: newId(), userId: ADA, amount: usd(amount - 1n), buffer: usd(1n) }));
  });

/** The admin unit of work with some repos' methods replaced, to make a step fail mid-transaction. */
const failing = (over: (r: Repos) => Partial<Repos>): UnitOfWork => ({ run: (fn) => t.adminUow.run((r) => fn({ ...r, ...over(r) })) });

beforeEach(async () => {
  clock = new FixedClock(NOW);
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada')`;
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values ('risk_settings', 1, ${t.owner.json(RISK as never)}, '1970-01-01', 'seed', 'test')`;
  await t.owner`insert into admins (id, email, name, role, status, created_at) values
    (${MAKER}, 'maker@settle.test', 'Maker', 'operations', 'active', ${NOW}),
    (${CHECKER}, 'checker@settle.test', 'Checker', 'operations', 'active', ${NOW}),
    (${BOSS}, 'boss@settle.test', 'Boss', 'owner', 'active', ${NOW}),
    (${DEMOTED}, 'demoted@settle.test', 'Demoted', 'support', 'active', ${NOW})`;
  await t.uow.run(async (r) => {
    await r.ledger.ensureAccount(HOLDER, "holder");
    await r.ledger.ensureAccount(userAvailable(ADA), "user_available");
  });
});

describe("adjustments: maker and checker", () => {
  it("a proposed credit_user approved by another operations admin posts one balanced entry and resolves its case", async () => {
    const caseSerial = await openCase();
    const serial = await propose(credit(), { reconCaseSerial: caseSerial });
    expect(serial).toBe("ADJ-1001");
    expect(await row(serial)).toMatchObject({ status: "proposed", entry_id: null });
    expect(await entries()).toEqual([]);
    clock.advance(MIN);

    const out = value(await approve(serial));
    expect(out.status).toBe("approved");
    const all = await entries();
    expect(all).toHaveLength(1);
    expect(out.entryId).toBe(all[0]?.id);
    expect(await postingsOf(out.entryId ?? "")).toEqual([
      { account_key: HOLDER, amount: "75000000" },
      { account_key: userAvailable(ADA), amount: "-75000000" },
    ]);
    expect(await available()).toBe($(75));
    const adj = await row(serial);
    expect(await caseRow(caseSerial)).toEqual({ status: "resolved", adjustment_id: adj?.id });
    expect(await caseEvents(caseSerial)).toEqual(["opened", "adjustment_proposed", "adjustment_posted", "resolved"]);
    expect(await audits()).toEqual([
      { action: "adjustment:propose", subject_id: serial, admin_id: MAKER, category: "REC", target: serial, after: "credit_user $75.00", request_id: "req-a1", auth: "platform" },
      { action: "adjustment:approve", subject_id: serial, admin_id: CHECKER, category: "REC", target: serial, after: "credit_user $75.00", request_id: "req-a2", auth: "platform" },
    ]);
  });

  it("the maker cannot approve from another session", async () => {
    const serial = await propose();
    const out = await approve(serial, actor(MAKER, "operations", "another-session"));
    expect(code(out)).toBe("ADJUSTMENT_SAME_ADMIN");
    expect(await row(serial)).toMatchObject({ status: "proposed", decided_by: null });
    expect(await entries()).toEqual([]);
  });

  it("an approver demoted to Support is refused", async () => {
    const serial = await propose();
    // The session still says operations; the database says support.
    const out = await approve(serial, actor(DEMOTED, "operations"));
    expect(code(out)).toBe("ADMIN_FORBIDDEN");
    expect(await row(serial)).toMatchObject({ status: "proposed" });
    expect(await entries()).toEqual([]);
    expect((await audits()).map((a) => a.action)).toEqual(["adjustment:propose"]);
  });

  it("an admin disabled since signing in is refused", async () => {
    const serial = await propose();
    await t.owner`update admins set status = 'disabled' where id = ${CHECKER}`;
    expect(code(await approve(serial))).toBe("ADMIN_FORBIDDEN");
  });

  it("$100.00 needs an owner; $99.99 does not", async () => {
    const big = await propose(credit($(100)));
    expect(code(await approve(big))).toBe("ADJUSTMENT_NEEDS_OWNER");
    expect(await row(big)).toMatchObject({ status: "proposed" });
    expect(value(await approve(big, BOSS_A)).status).toBe("approved");

    const small = await propose(credit($(99.99)));
    expect(value(await approve(small)).status).toBe("approved");
    expect(await available()).toBe($(199.99));
  });

  it("debit_user beyond the available balance is refused and posts nothing", async () => {
    await posted(credit($(20)));
    const serial = await propose(debit($(20.01)));
    expect(code(await approve(serial))).toBe("ADJUSTMENT_INSUFFICIENT");
    expect(await row(serial)).toMatchObject({ status: "proposed", entry_id: null });
    expect(await entries()).toHaveLength(1);
    expect(await available()).toBe($(20));

    const exact = await propose(debit($(20)));
    expect(value(await approve(exact)).status).toBe("approved");
    expect(await available()).toBe(0n);
  });

  it("reversing a credit_user beyond the available balance is refused and posts nothing", async () => {
    const original = await posted(credit($(75)));
    await spend($(50));
    const reversal = await propose({ template: "reverse", of: original });
    expect(code(await approve(reversal))).toBe("ADJUSTMENT_INSUFFICIENT");
    expect(await row(reversal)).toMatchObject({ status: "proposed", entry_id: null });
    expect(await entries()).toHaveLength(1);
    expect(await available()).toBe($(25));
  });

  it("reversing a suspense_to_user beyond the available balance is refused (P16)", async () => {
    const caseSerial = await openCase();
    value(await approve(await propose({ template: "holder_surplus", holderKey: HOLDER, amount: $(10) }, { reconCaseSerial: caseSerial })));
    const original = await propose({ template: "suspense_to_user", userId: ADA, amount: $(4) }, { reconCaseSerial: caseSerial });
    value(await approve(original));
    await spend($(2));
    const reversal = await propose({ template: "reverse", of: original });
    expect(code(await approve(reversal))).toBe("ADJUSTMENT_INSUFFICIENT");
    expect(await entries()).toHaveLength(2);
  });

  it("suspense_to_user never takes settle:suspense, or its case's share of it, below zero", async () => {
    const suspense = () => t.uow.run(async (r) => ((await r.ledger.exists("settle:suspense")) ? r.ledger.balance("settle:suspense") : 0n));
    const move = (amount: Usd): AdjustmentSpec => ({ template: "suspense_to_user", userId: ADA, amount });
    const other = holder("fake", "acct-ada-2", "USDC");
    const a = await openCase();
    const b = await openCaseOn(other);
    // Nothing held for the case yet: refused before anything is recorded.
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: move($(1)), reconCaseSerial: a, reason: "missed deposit" }))).toBe("ADJUSTMENT_INSUFFICIENT");
    expect(await t.owner`select id from adjustments`).toEqual([]);

    value(await approve(await propose({ template: "holder_surplus", holderKey: HOLDER, amount: $(5) }, { reconCaseSerial: a })));
    value(await approve(await propose({ template: "holder_surplus", holderKey: other, amount: $(10) }, { reconCaseSerial: b })));
    // Suspense holds $15, but only $5 of it is case a's.
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: move($(5.01)), reconCaseSerial: a, reason: "missed deposit" }))).toBe("ADJUSTMENT_INSUFFICIENT");

    // A move on each case, approved at once: each takes only its own case's money.
    const ma = await propose(move($(3)), { reconCaseSerial: a });
    const mb = await propose(move($(3)), { reconCaseSerial: b });
    const outs = await Promise.all([approve(ma, CHECKER_A), approve(mb, BOSS_A)]);
    expect(outs.map(code)).toEqual(["ok", "ok"]);
    expect(await suspense()).toBe($(9));
    expect(await available()).toBe($(6));
  });

  it("a holder_surplus on a surplus case parks the money and leaves the case open; the move to the user resolves it", async () => {
    const caseSerial = await openCase();
    const park = await propose({ template: "holder_surplus", holderKey: HOLDER, amount: $(75) }, { reconCaseSerial: caseSerial });
    clock.advance(MIN);
    const parked = value(await approve(park));
    clock.advance(MIN);
    expect(parked.status).toBe("approved");
    expect(await caseRow(caseSerial)).toEqual({ status: "open", adjustment_id: null });
    expect(await caseEvents(caseSerial)).toEqual(["opened", "adjustment_proposed", "adjustment_posted"]);
    expect(await t.uow.run((r) => r.ledger.balance("settle:suspense"))).toBe($(75));

    const move = await propose({ template: "suspense_to_user", userId: ADA, amount: $(75) }, { reconCaseSerial: caseSerial });
    clock.advance(MIN);
    value(await approve(move));
    expect(await caseRow(caseSerial)).toEqual({ status: "resolved", adjustment_id: (await row(move))?.id });
    expect(await caseEvents(caseSerial)).toEqual(["opened", "adjustment_proposed", "adjustment_posted", "adjustment_proposed", "adjustment_posted", "resolved"]);
    expect(await available()).toBe($(75));
  });

  describe("a surplus parked in suspense", () => {
    const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => silent } as never;
    const resolveByHand = (serial: string) =>
      resolveReconCase({ uow: t.adminUow, clock, log: silent }, { ...CHECKER_A, sudoUntil: new Date(clock.now().getTime() + 5 * MIN) }, { serial, reason: "explained by the statement" });
    const hold = (amount: Usd): AdjustmentSpec => ({ template: "holder_surplus", holderKey: HOLDER, amount });
    const move = (amount: Usd): AdjustmentSpec => ({ template: "suspense_to_user", userId: ADA, amount });
    /** Proposes linked to the case, a minute passes, the checker approves, a minute passes: the serial. */
    async function linked(caseSerial: string, spec: AdjustmentSpec | { template: "reverse"; of: string }): Promise<string> {
      const serial = await propose(spec, { reconCaseSerial: caseSerial });
      clock.advance(MIN);
      value(await approve(serial));
      clock.advance(MIN);
      return serial;
    }

    it("takes one held surplus per case: a second is refused on propose and on approve (N1)", async () => {
      const caseSerial = await openCase();
      // Two proposals may not wait at once, so the second is proposed unlinked and its approval is checked by linking a fresh row.
      const first = await linked(caseSerial, hold($(75)));
      const again = await proposeAdjustment(deps(), MAKER_A, { spec: hold($(1)), reconCaseSerial: caseSerial, reason: "missed deposit" });
      expect(again).toMatchObject({ kind: "rejected", code: "CONFLICT" });
      expect(again.kind === "rejected" ? again.message : "").toContain(first);
      // An approval is refused too: a row linked before the first was approved (inserted as the owner, as an old proposal would be).
      const cid = (await t.owner<{ id: string }[]>`select id from recon_cases where serial = ${caseSerial}`)[0]?.id ?? "";
      const stale = await propose({ template: "holder_surplus", holderKey: holder("fake", "acct-ada-2", "USDC"), amount: $(1) }, { reconCaseSerial: await openCaseOn(holder("fake", "acct-ada-2", "USDC")) });
      await t.owner`update adjustments set recon_case_id = ${cid} where serial = ${stale}`;
      expect(code(await approve(stale))).toBe("CONFLICT");
      expect(await t.uow.run((r) => r.ledger.balance("settle:suspense"))).toBe($(75));
      // Once reversed (and the stale proposal withdrawn), the case holds nothing and resolves.
      value(await cancelAdjustment(deps(), MAKER_A, { serial: stale, note: "withdrawn" }));
      await posted({ template: "reverse", of: first });
      expect((await caseRow(caseSerial))?.status).toBe("resolved");
    });

    it("a partial move leaves the case open with the rest held; the move that empties it resolves it (N2a)", async () => {
      const caseSerial = await openCase();
      await linked(caseSerial, hold($(75)));
      await linked(caseSerial, move($(30)));
      expect(await caseRow(caseSerial)).toEqual({ status: "open", adjustment_id: null });
      expect(await available()).toBe($(30));
      const last = await linked(caseSerial, move($(45)));
      expect(await caseRow(caseSerial)).toEqual({ status: "resolved", adjustment_id: (await row(last))?.id });
      expect(await available()).toBe($(75));
    });

    it("is never resolved by hand while money is held, and says how out (N2b)", async () => {
      const caseSerial = await openCase();
      const held = await linked(caseSerial, hold($(75)));
      const out = await resolveByHand(caseSerial);
      expect(out).toMatchObject({ kind: "rejected", code: "CONFLICT" });
      expect(out.kind === "rejected" ? out.message : "").toBe(`${caseSerial} still holds $75.00 in suspense for this case. Move it to the user, or reverse ${held}, before resolving.`);
      expect((await caseRow(caseSerial))?.status).toBe("open");
      await linked(caseSerial, move($(75)));
      expect((await caseRow(caseSerial))?.status).toBe("resolved");
    });

    it("refuses a reversal that would put money back in suspense for a resolved case, which cannot reopen (N2c)", async () => {
      const caseSerial = await openCase();
      await linked(caseSerial, hold($(75)));
      const moved = await linked(caseSerial, move($(75)));
      expect((await caseRow(caseSerial))?.status).toBe("resolved");
      const refused = await proposeAdjustment(deps(), MAKER_A, { spec: { template: "reverse", of: moved }, reason: "attributed to the wrong user" });
      expect(refused).toMatchObject({ kind: "rejected", code: "CONFLICT" });
      expect(refused.kind === "rejected" ? refused.message : "").toBe(`Reversing ${moved} would put money back in suspense for ${caseSerial}, which is resolved and cannot reopen. Nothing was changed.`);
      // A reversal proposed before the case resolved is refused at approval (a row resolved behind its back, as the owner).
      const other = await openCaseOn(holder("fake", "acct-ada-2", "USDC"));
      await linked(other, { template: "holder_surplus", holderKey: holder("fake", "acct-ada-2", "USDC"), amount: $(10) });
      const part = await linked(other, move($(4)));
      const reversal = await propose({ template: "reverse", of: part });
      await t.adminUow.run((r) => r.recon.resolve(other, { by: CHECKER, note: "closed behind its back", at: clock.now() }));
      expect(code(await approve(reversal))).toBe("CONFLICT");
      expect(await available()).toBe($(79));
    });

    describe("held per case", () => {
      const caseId = async (serial: string) => (await t.owner<{ id: string }[]>`select id from recon_cases where serial = ${serial}`)[0]?.id;
      const heldOf = async (serial: string) =>
        t.adminUow.run(async (r) => {
          const c = await r.recon.caseBySerial(serial);
          return c ? r.adjustments.suspenseHeldForCase(c.id) : null;
        });

      it("rule 1: holder_surplus and suspense_to_user are proposed only from a wallet_surplus case", async () => {
        const shortfall = await openCaseOn(holder("fake", "acct-ada-2", "USDC"), "wallet_shortfall");
        expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: hold($(5)), reason: "missed deposit" }))).toBe("VALIDATION");
        expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: move($(5)), reason: "missed deposit" }))).toBe("VALIDATION");
        expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: hold($(5)), reconCaseSerial: shortfall, reason: "missed deposit" }))).toBe("VALIDATION");
        expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: move($(5)), reconCaseSerial: shortfall, reason: "missed deposit" }))).toBe("VALIDATION");
        expect(await t.owner`select id from adjustments`).toEqual([]);
      });

      it("rule 2: a reversal is linked to its original's case", async () => {
        const caseSerial = await openCase();
        await linked(caseSerial, hold($(75)));
        const moved = await linked(caseSerial, move($(30)));
        const other = await openCaseOn(holder("fake", "acct-ada-2", "USDC"));
        expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: { template: "reverse", of: moved }, reconCaseSerial: other, reason: "wrong user" }))).toBe("VALIDATION");
        const reversal = await propose({ template: "reverse", of: moved });
        const stored = (await t.owner<{ recon_case_id: string | null }[]>`select recon_case_id from adjustments where serial = ${reversal}`)[0];
        expect(stored?.recon_case_id).toBe(await caseId(caseSerial));
        expect((await caseEvents(caseSerial)).at(-1)).toBe("adjustment_proposed");
        // It is the case's one live adjustment.
        expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: move($(1)), reconCaseSerial: caseSerial, reason: "the rest" }))).toBe("CONFLICT");
      });

      it("rule 4: a credit_user on a case with money held leaves it open", async () => {
        const caseSerial = await openCase();
        await linked(caseSerial, hold($(75)));
        await linked(caseSerial, credit($(5)));
        expect(await caseRow(caseSerial)).toEqual({ status: "open", adjustment_id: null });
        expect(await heldOf(caseSerial)).toBe($(75));
      });

      it("rule 4: a linked reversal of a move refills the case's held money and leaves it open", async () => {
        const caseSerial = await openCase();
        await linked(caseSerial, hold($(75)));
        const moved = await linked(caseSerial, move($(30)));
        expect(await heldOf(caseSerial)).toBe($(45));
        value(await approve(await propose({ template: "reverse", of: moved })));
        expect(await caseRow(caseSerial)).toEqual({ status: "open", adjustment_id: null });
        expect(await heldOf(caseSerial)).toBe($(75));
        expect(await available()).toBe(0n);
      });

      it("rule 4: a direct credit_user with nothing held resolves the case", async () => {
        const caseSerial = await openCase();
        const credited = await linked(caseSerial, credit($(75)));
        expect(await caseRow(caseSerial)).toEqual({ status: "resolved", adjustment_id: (await row(credited))?.id });
        expect(await heldOf(caseSerial)).toBe(0n);
      });

      it("rule 5: after a partial move the surplus cannot be reversed, and the copy does not suggest it", async () => {
        const caseSerial = await openCase();
        const other = await openCaseOn(holder("fake", "acct-ada-2", "USDC"));
        await linked(other, { template: "holder_surplus", holderKey: holder("fake", "acct-ada-2", "USDC"), amount: $(10) });
        const parked = await linked(caseSerial, hold($(10)));
        const moved = await linked(caseSerial, move($(4)));
        const refused = await proposeAdjustment(deps(), MAKER_A, { spec: { template: "reverse", of: parked }, reason: "parked by mistake" });
        expect(refused).toMatchObject({ kind: "rejected", code: "CONFLICT" });
        expect(await t.uow.run((r) => r.ledger.balance("settle:suspense"))).toBe($(16));
        const hand = await resolveByHand(caseSerial);
        expect(hand.kind === "rejected" ? hand.message : "").toBe(`${caseSerial} still holds $6.00 in suspense for this case. Move it to the user before resolving.`);
        // Once the move is reversed the case holds the whole surplus again, and reversing it empties and resolves the case.
        value(await approve(await propose({ template: "reverse", of: moved })));
        value(await approve(await propose({ template: "reverse", of: parked })));
        expect((await caseRow(caseSerial))?.status).toBe("resolved");
        expect(await heldOf(other)).toBe($(10));
      });

      it("rule 6: nothing changes what a resolved case holds", async () => {
        const caseSerial = await openCase();
        const parked = await linked(caseSerial, hold($(75)));
        await linked(caseSerial, move($(75)));
        expect((await caseRow(caseSerial))?.status).toBe("resolved");
        expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: { template: "reverse", of: parked }, reason: "parked by mistake" }))).toBe("CONFLICT");
        expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: hold($(1)), reconCaseSerial: caseSerial, reason: "more surplus" }))).toBe("CONFLICT");
        // A reversal that leaves suspense alone is still allowed on a resolved case, which stays resolved.
        const direct = await openCaseOn(holder("fake", "acct-ada-2", "USDC"));
        const credited = await linked(direct, { template: "credit_user", userId: ADA, holderKey: holder("fake", "acct-ada-2", "USDC"), amount: $(5) });
        value(await approve(await propose({ template: "reverse", of: credited })));
        expect((await caseRow(direct))?.status).toBe("resolved");
        expect(await heldOf(caseSerial)).toBe(0n);
      });
    });
  });

  it("approving twice posts once", async () => {
    const serial = await propose();
    value(await approve(serial));
    expect(code(await approve(serial))).toBe("ADJUSTMENT_NOT_PENDING");
    expect(code(await approve(serial, BOSS_A))).toBe("ADJUSTMENT_NOT_PENDING");
    expect(await entries()).toHaveLength(1);
    expect(await available()).toBe($(75));
  });

  it("an approval records entry_id through setEntry", async () => {
    const serial = await propose();
    const out = value(await approve(serial));
    const adj = await row(serial);
    expect(adj).toMatchObject({ status: "approved", decided_by: CHECKER, decision_note: "checked the statement", entry_id: out.entryId });
    expect(await entries()).toEqual([{ id: out.entryId, idempotency_key: `adjustment:${adj?.id}` }]);
  });

  it("a reversal negates the original and needs its own approval", async () => {
    const original = await posted(credit($(75)));
    const reversal = await propose({ template: "reverse", of: original });
    const orig = await row(original);
    expect(await row(reversal)).toMatchObject({ status: "proposed", reverses_id: orig?.id, entry_id: null });
    expect(await entries()).toHaveLength(1);
    expect(await available()).toBe($(75));

    expect(code(await approve(reversal, MAKER_A))).toBe("ADJUSTMENT_SAME_ADMIN");
    const out = value(await approve(reversal));
    expect(await postingsOf(out.entryId ?? "")).toEqual([
      { account_key: HOLDER, amount: "-75000000" },
      { account_key: userAvailable(ADA), amount: "75000000" },
    ]);
    expect(await available()).toBe(0n);
    expect((await audits()).map((a) => [a.action, a.after])).toEqual([
      ["adjustment:propose", "credit_user $75.00"],
      ["adjustment:approve", "credit_user $75.00"],
      ["adjustment:propose", "reverse $75.00"],
      ["adjustment:approve", "reverse $75.00"],
    ]);
  });

  it("a proposal older than 7 days expires", async () => {
    const caseSerial = await openCase();
    const serial = await propose(credit(), { reconCaseSerial: caseSerial });
    clock.advance(7 * DAY - 1);
    const young = await propose(credit($(1)));
    clock.advance(1);
    expect(code(await approve(serial))).toBe("ADJUSTMENT_EXPIRED");
    expect(await row(serial)).toMatchObject({ status: "cancelled", decided_by: null, decision_note: "expired", entry_id: null });
    expect(await caseEvents(caseSerial)).toEqual(["opened", "adjustment_proposed", "adjustment_cancelled"]);
    // The expiry is the system's, not the triggering admin's decision: no admin_id, the trigger named in the note.
    expect(await t.owner`select e.actor, e.detail from recon_case_events e join recon_cases c on c.id = e.case_id
      where c.serial = ${caseSerial} and e.event = 'adjustment_cancelled'`).toEqual([{ actor: "system", detail: expect.objectContaining({ reason: "expired", serial }) }]);
    const expiry = await t.owner`select actor, action, subject_id, note, admin_id, category, target, after, request_id from ops_audit where action = 'adjustment:expire'`;
    expect(expiry).toEqual([
      { actor: "system", action: "adjustment:expire", subject_id: serial, note: `expired on decide by ${CHECKER}`, admin_id: null, category: "REC", target: serial, after: "credit_user $75.00", request_id: "req-a2" },
    ]);
    expect(await caseRow(caseSerial)).toMatchObject({ status: "open" });
    expect(code(await decideAdjustment(deps(), CHECKER_A, { serial, decision: "reject", note: "late" }))).toBe("ADJUSTMENT_NOT_PENDING");
    expect(await entries()).toEqual([]);
    // One a millisecond short of 7 days still decides.
    expect(value(await approve(young)).status).toBe("approved");
  });

  it("a read-only session cannot trigger an expiry", async () => {
    const serial = await propose();
    clock.advance(8 * DAY);
    expect(code(await approve(serial, actor(DEMOTED, "read_only")))).toBe("ADMIN_FORBIDDEN");
    expect(code(await approve(serial, actor(DEMOTED, "support")))).toBe("ADMIN_FORBIDDEN");
    expect(await row(serial)).toMatchObject({ status: "proposed", decided_at: null });
    expect((await audits()).map((a) => a.action)).toEqual(["adjustment:propose"]);
  });

  it("two proposals on one case: the second is refused", async () => {
    const caseSerial = await openCase();
    const first = await propose(credit(), { reconCaseSerial: caseSerial });
    expect(code(await proposeAdjustment(deps(), CHECKER_A, { spec: credit($(5)), reconCaseSerial: caseSerial, reason: "the rest" }))).toBe("CONFLICT");
    expect(await t.owner`select serial from adjustments`).toEqual([{ serial: first }]);
    // Once the first is rejected the case is free for another.
    value(await decideAdjustment(deps(), CHECKER_A, { serial: first, decision: "reject", note: "wrong amount" }));
    expect(await propose(credit($(5)), { reconCaseSerial: caseSerial })).toBe("ADJ-1002");
  });

  it("approving after the linked case was resolved posts nothing", async () => {
    const caseSerial = await openCase();
    const serial = await propose(credit(), { reconCaseSerial: caseSerial });
    await t.adminUow.run((r) => r.recon.resolve(caseSerial, { by: CHECKER, note: "explained by a late deposit", at: clock.now() }));
    expect(code(await approve(serial))).toBe("RECON_CASE_RESOLVED");
    expect(await row(serial)).toMatchObject({ status: "proposed", entry_id: null });
    expect(await entries()).toEqual([]);
    expect(await available()).toBe(0n);
    expect(await caseRow(caseSerial)).toEqual({ status: "resolved", adjustment_id: null });
  });

  it("an audit write that fails during approve rolls back the post, the status, entry_id and the case", async () => {
    const caseSerial = await openCase();
    const serial = await propose(credit(), { reconCaseSerial: caseSerial });
    const noAudit = failing((r) => ({ compliance: { ...r.compliance, audit: async () => Promise.reject(new Error("audit failed")) } }));
    await expect(approve(serial, CHECKER_A, noAudit)).rejects.toThrow("audit failed");
    expect(await row(serial)).toMatchObject({ status: "proposed", decided_by: null, entry_id: null });
    expect(await entries()).toEqual([]);
    expect(await available()).toBe(0n);
    expect(await caseRow(caseSerial)).toEqual({ status: "open", adjustment_id: null });
    expect(await caseEvents(caseSerial)).toEqual(["opened", "adjustment_proposed"]);
  });

  it("two concurrent approvals post once; the other is refused", async () => {
    const serial = await propose();
    const outs = await Promise.all([approve(serial, CHECKER_A), approve(serial, BOSS_A)]);
    expect(outs.map(code).sort()).toEqual(["ADJUSTMENT_NOT_PENDING", "ok"]);
    expect(await entries()).toHaveLength(1);
    expect(await available()).toBe($(75));
  });

  it("a reversal negates the postings stored under the original's entry, not a rebuild of its spec", async () => {
    const other = holder("fake", "acct-other", "USDC");
    await t.uow.run((r) => r.ledger.ensureAccount(other, "holder"));
    const original = await posted(credit($(75)));
    const reversal = await propose({ template: "reverse", of: original });
    // A spec read back differently today (another holder) must not change what the reversal posts.
    const drifted = failing((r) => ({
      adjustments: {
        ...r.adjustments,
        forUpdate: async (s: string) => {
          const a = await r.adjustments.forUpdate(s);
          return a && a.serial === original && a.spec.template === "credit_user" ? { ...a, spec: { ...a.spec, holderKey: other } } : a;
        },
        get: async (s: string) => {
          const a = await r.adjustments.get(s);
          return a && a.serial === original && a.spec.template === "credit_user" ? { ...a, spec: { ...a.spec, holderKey: other } } : a;
        },
      },
    }));
    const out = value(await approve(reversal, CHECKER_A, drifted));
    expect(await postingsOf(out.entryId ?? "")).toEqual([
      { account_key: HOLDER, amount: "-75000000" },
      { account_key: userAvailable(ADA), amount: "75000000" },
    ]);
  });

  it("a rejection appends adjustment_rejected to the linked case", async () => {
    const caseSerial = await openCase();
    const serial = await propose(credit(), { reconCaseSerial: caseSerial });
    clock.advance(MIN);
    const out = value(await decideAdjustment(deps(), CHECKER_A, { serial, decision: "reject", note: "wrong holder" }));
    expect(out).toEqual({ status: "rejected" });
    expect(await row(serial)).toMatchObject({ status: "rejected", decided_by: CHECKER, decision_note: "wrong holder", entry_id: null });
    expect(await caseEvents(caseSerial)).toEqual(["opened", "adjustment_proposed", "adjustment_rejected"]);
    expect(await caseRow(caseSerial)).toMatchObject({ status: "open", adjustment_id: null });
    expect(await entries()).toEqual([]);
    expect((await audits()).map((a) => [a.action, a.admin_id, a.category])).toEqual([
      ["adjustment:propose", MAKER, "REC"],
      ["adjustment:reject", CHECKER, "REC"],
    ]);
  });

  it("the maker can cancel their own proposal; another admin cannot", async () => {
    const caseSerial = await openCase();
    const serial = await propose(credit(), { reconCaseSerial: caseSerial });
    clock.advance(MIN);
    expect(code(await cancelAdjustment(deps(), CHECKER_A, { serial, note: "not yours" }))).toBe("ADMIN_FORBIDDEN");
    expect(code(await cancelAdjustment(deps(), BOSS_A, { serial, note: "not yours" }))).toBe("ADMIN_FORBIDDEN");
    expect(await row(serial)).toMatchObject({ status: "proposed" });

    expect(value(await cancelAdjustment(deps(), MAKER_A, { serial, note: "typo in the amount" }))).toEqual({ status: "cancelled" });
    expect(await row(serial)).toMatchObject({ status: "cancelled", decided_by: MAKER, decision_note: "typo in the amount" });
    expect(await caseEvents(caseSerial)).toEqual(["opened", "adjustment_proposed", "adjustment_cancelled"]);
    expect((await audits()).map((a) => [a.action, a.admin_id, a.category, a.target])).toEqual([
      ["adjustment:propose", MAKER, "REC", serial],
      ["adjustment:cancel", MAKER, "REC", serial],
    ]);
    expect(code(await cancelAdjustment(deps(), MAKER_A, { serial, note: "again" }))).toBe("ADJUSTMENT_NOT_PENDING");
    expect(code(await approve(serial))).toBe("ADJUSTMENT_NOT_PENDING");
  });

  it("a reason with an account number is refused", async () => {
    const out = await proposeAdjustment(deps(), MAKER_A, { spec: credit(), reason: "credit to acct 0123456789" });
    expect(code(out)).toBe("ADMIN_REASON_PII");
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: credit(), reason: "   " }))).toBe("ADMIN_REASON_REQUIRED");
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: credit(), reason: "x".repeat(501) }))).toBe("ADMIN_REASON_REQUIRED");
    expect(await t.owner`select id from adjustments`).toEqual([]);
    const serial = await propose();
    expect(code(await decideAdjustment(deps(), CHECKER_A, { serial, decision: "approve", note: "called +2348031234567" }))).toBe("ADMIN_REASON_PII");
    expect(code(await cancelAdjustment(deps(), MAKER_A, { serial, note: "" }))).toBe("ADMIN_REASON_REQUIRED");
    expect(await row(serial)).toMatchObject({ status: "proposed" });
    expect(await audits()).toHaveLength(1);
  });

  it("every step writes its audit row in the same transaction", async () => {
    const caseSerial = await openCase();
    const serial = await propose(credit(), { reconCaseSerial: caseSerial });
    const boom = failing((r) => ({ ledger: { ...r.ledger, post: async () => Promise.reject(new Error("post failed")) } }));
    await expect(approve(serial, CHECKER_A, boom)).rejects.toThrow("post failed");
    expect(await row(serial)).toMatchObject({ status: "proposed", decided_by: null, entry_id: null });
    expect((await audits()).map((a) => a.action)).toEqual(["adjustment:propose"]);
    expect(await caseRow(caseSerial)).toMatchObject({ status: "open", adjustment_id: null });
    expect(await caseEvents(caseSerial)).toEqual(["opened", "adjustment_proposed"]);
    expect(await entries()).toEqual([]);

    // The proposal's own audit row rolls back with it too.
    const noAudit = failing((r) => ({ compliance: { ...r.compliance, audit: async () => Promise.reject(new Error("audit failed")) } }));
    await expect(proposeAdjustment(deps(noAudit), MAKER_A, { spec: credit(), reason: "second try" })).rejects.toThrow("audit failed");
    expect(await t.owner`select serial from adjustments`).toEqual([{ serial }]);
    expect(await caseEvents(caseSerial)).toEqual(["opened", "adjustment_proposed"]);
  });

  it("approve, post and setEntry happen in one transaction: a refused setEntry undoes the post", async () => {
    const serial = await propose();
    const noEntry = failing((r) => ({ adjustments: { ...r.adjustments, setEntry: async () => false } }));
    await expect(approve(serial, CHECKER_A, noEntry)).rejects.toThrow();
    expect(await row(serial)).toMatchObject({ status: "proposed", entry_id: null });
    expect(await entries()).toEqual([]);
    expect(await available()).toBe(0n);
  });
});

describe("adjustments: proposing", () => {
  it("needs adjustments.propose", async () => {
    expect(code(await proposeAdjustment(deps(), actor(DEMOTED, "support"), { spec: credit(), reason: "missed deposit" }))).toBe("ADMIN_FORBIDDEN");
    expect(code(await proposeAdjustment(deps(), actor(DEMOTED, "read_only"), { spec: credit(), reason: "missed deposit" }))).toBe("ADMIN_FORBIDDEN");
    expect(await t.owner`select id from adjustments`).toEqual([]);
  });

  it("an amount above the largest adjustment is refused", async () => {
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: credit($(10_000.01)), reason: "missed deposit" }))).toBe("ADJUSTMENT_TOO_LARGE");
    expect(await propose(credit($(10_000)))).toBe("ADJ-1001");
  });

  it("every account the spec names must exist", async () => {
    const ghost = "0192f0a0-0000-7000-8000-0000000000ff";
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: { template: "credit_user", userId: ADA, holderKey: holder("fake", "nobody", "USDC"), amount: $(1) }, reason: "missed deposit" }))).toBe("NOT_FOUND");
    const caseSerial = await openCase();
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: { template: "suspense_to_user", userId: ghost, amount: $(1) }, reconCaseSerial: caseSerial, reason: "missed deposit" }))).toBe("NOT_FOUND");
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: { template: "holder_loss", holderKey: "user:x:available", amount: $(1) }, reason: "missed deposit" }))).toBe("VALIDATION");
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: credit(usd(0n)), reason: "missed deposit" }))).toBe("VALIDATION");
    // The settle-side counterparts need not exist: approval creates them.
    const serial = await propose({ template: "holder_surplus", holderKey: HOLDER, amount: $(3) }, { reconCaseSerial: caseSerial });
    value(await approve(serial));
    expect(await t.uow.run((r) => r.ledger.balance("settle:suspense"))).toBe($(3));
  });

  it("links a case: appends adjustment_proposed; an unknown or resolved case is refused", async () => {
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: credit(), reconCaseSerial: "D-9999", reason: "missed deposit" }))).toBe("NOT_FOUND");
    const caseSerial = await openCase();
    await t.adminUow.run((r) => r.recon.resolve(caseSerial, { by: CHECKER, note: "explained", at: NOW }));
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: credit(), reconCaseSerial: caseSerial, reason: "missed deposit" }))).toBe("RECON_CASE_RESOLVED");
    expect(await t.owner`select id from adjustments`).toEqual([]);
  });

  it("reverse needs an approved, posted adjustment", async () => {
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: { template: "reverse", of: "ADJ-9999" }, reason: "undo" }))).toBe("NOT_FOUND");
    const pending = await propose();
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: { template: "reverse", of: pending }, reason: "undo" }))).toBe("ADJUSTMENT_NOT_PENDING");
    value(await decideAdjustment(deps(), CHECKER_A, { serial: pending, decision: "reject", note: "no" }));
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: { template: "reverse", of: pending }, reason: "undo" }))).toBe("ADJUSTMENT_NOT_PENDING");
  });

  it("a reversal cannot be reversed, and an original is reversed at most once", async () => {
    const original = await posted();
    const first = await propose({ template: "reverse", of: original });
    // A second reversal while the first is pending.
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: { template: "reverse", of: original }, reason: "undo again" }))).toBe("ADJUSTMENT_NOT_PENDING");
    value(await approve(first));
    // A second reversal once the first is approved.
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: { template: "reverse", of: original }, reason: "undo again" }))).toBe("ADJUSTMENT_NOT_PENDING");
    // Reversing the reversal.
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: { template: "reverse", of: first }, reason: "redo" }))).toBe("ADJUSTMENT_NOT_PENDING");
    expect(await t.owner`select serial from adjustments order by serial`).toEqual([{ serial: original }, { serial: first }]);
  });

  it("a rejected or cancelled reversal frees the original for another", async () => {
    const original = await posted();
    const first = await propose({ template: "reverse", of: original });
    value(await cancelAdjustment(deps(), MAKER_A, { serial: first, note: "wrong reason" }));
    const second = await propose({ template: "reverse", of: original });
    value(await approve(second));
    expect(await available()).toBe(0n);
  });
});

describe("adjustments: approving a reversal re-checks its original under the lock", () => {
  /** Stores a row straight through the repo, past the use case's checks, as a stale or tampered proposal would be. */
  const rawPropose = (spec: Parameters<Repos["adjustments"]["propose"]>[0]["spec"]) =>
    t.adminUow.run((r) => r.adjustments.propose({ id: newId(), spec, userId: ADA, reason: "raw", proposedBy: MAKER, proposedAt: NOW }));

  it("refuses to approve the reversal of an original that has no entry_id", async () => {
    const original = await rawPropose(credit());
    await t.adminUow.run((r) => r.adjustments.decide(original.id, { status: "approved", by: CHECKER, at: NOW, note: "never posted" }));
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: { template: "reverse", of: original.serial }, reason: "undo" }))).toBe("ADJUSTMENT_NOT_PENDING");
    const reversal = await rawPropose({ template: "reverse", of: original.id, amount: $(75) });
    expect(code(await approve(reversal.serial))).toBe("ADJUSTMENT_NOT_PENDING");
    expect(await row(reversal.serial)).toMatchObject({ status: "proposed", entry_id: null });
    expect(await entries()).toEqual([]);
  });

  it("refuses to approve the reversal of a reversal", async () => {
    const original = await posted();
    const first = await propose({ template: "reverse", of: original });
    value(await approve(first));
    const firstId = (await row(first))?.id ?? "";
    const again = await rawPropose({ template: "reverse", of: firstId, amount: $(75) });
    expect(code(await approve(again.serial))).toBe("ADJUSTMENT_NOT_PENDING");
    expect(await entries()).toHaveLength(2);
    expect(await available()).toBe(0n);
  });
});

describe("adjustments: wallet cases name their own holder and amount", () => {
  const other = holder("fake", "acct-ada-2", "USDC");

  it("a holder_surplus or holder_loss on a wallet case must name the case's holder", async () => {
    const surplus = await openCase();
    const shortfall = await openCaseOn(other, "wallet_shortfall");
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: { template: "holder_surplus", holderKey: other, amount: $(1) }, reconCaseSerial: surplus, reason: "missed deposit" }))).toBe("VALIDATION");
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: { template: "holder_loss", holderKey: HOLDER, amount: $(1) }, reconCaseSerial: shortfall, reason: "lost at the provider" }))).toBe("VALIDATION");
    expect(await t.owner`select id from adjustments`).toEqual([]);
  });

  it("a holder_surplus or holder_loss on a wallet case moves at most the case's amount", async () => {
    const surplus = await openCase(); // $75
    const shortfall = await openCaseOn(other, "wallet_shortfall"); // $10
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: { template: "holder_surplus", holderKey: HOLDER, amount: $(75.01) }, reconCaseSerial: surplus, reason: "missed deposit" }))).toBe("ADJUSTMENT_TOO_LARGE");
    expect(code(await proposeAdjustment(deps(), MAKER_A, { spec: { template: "holder_loss", holderKey: other, amount: $(10.01) }, reconCaseSerial: shortfall, reason: "lost at the provider" }))).toBe("ADJUSTMENT_TOO_LARGE");
    expect(await t.owner`select id from adjustments`).toEqual([]);
    expect(await propose({ template: "holder_surplus", holderKey: HOLDER, amount: $(75) }, { reconCaseSerial: surplus })).toBe("ADJ-1001");
    expect(await propose({ template: "holder_loss", holderKey: other, amount: $(4) }, { reconCaseSerial: shortfall })).toBe("ADJ-1002");
  });

  it("approval checks the amount again: a run may have shrunk the case since the proposal", async () => {
    const surplus = await openCase(); // $75
    const serial = await propose({ template: "holder_surplus", holderKey: HOLDER, amount: $(75) }, { reconCaseSerial: surplus });
    await t.owner`update recon_cases set amount = ${String($(70))}::numeric where serial = ${surplus}`;
    expect(code(await approve(serial))).toBe("ADJUSTMENT_TOO_LARGE");
    expect(await entries()).toEqual([]);
  });
});

describe("adjustments: never take the fee wallet or a holder below zero", () => {
  it("a holder_loss larger than the holder's ledger balance is refused on approval", async () => {
    const shortfall = await openCaseOn(HOLDER, "wallet_shortfall"); // $10, the holder holds nothing yet
    const loss = await propose({ template: "holder_loss", holderKey: HOLDER, amount: $(5) }, { reconCaseSerial: shortfall });
    expect(code(await approve(loss))).toBe("ADJUSTMENT_INSUFFICIENT");
    expect(await row(loss)).toMatchObject({ status: "proposed", entry_id: null });
    expect(await entries()).toEqual([]);
    // Once the holder holds enough, the same proposal posts.
    await posted(credit($(5)));
    value(await approve(loss));
    expect(await t.uow.run((r) => r.ledger.balance(HOLDER))).toBe(0n);
  });

  it("a debit_user larger than the holder's ledger balance is refused on approval", async () => {
    await posted(credit($(5)));
    // Ada holds $5 on this holder; another holder of hers is empty.
    const empty = holder("fake", "acct-ada-2", "USDC");
    await t.uow.run((r) => r.ledger.ensureAccount(empty, "holder"));
    const serial = await propose({ template: "debit_user", userId: ADA, holderKey: empty, amount: $(1) });
    expect(code(await approve(serial))).toBe("ADJUSTMENT_INSUFFICIENT");
    expect(await available()).toBe($(5));
  });

  it("a fee_wallet_sweep larger than the fee wallet is refused on approval", async () => {
    const serial = await propose({ template: "fee_wallet_sweep", amount: $(1) });
    expect(code(await approve(serial))).toBe("ADJUSTMENT_INSUFFICIENT");
    expect(await entries()).toEqual([]);
  });
});

describe("adjustments: sudo", () => {
  const lapsed = (a: AdminCaller): AdminCaller => ({ ...a, sudoUntil: new Date(NOW.getTime() - 1) });

  it("proposing needs a fresh passkey check", async () => {
    expect(code(await proposeAdjustment(deps(), lapsed(MAKER_A), { spec: credit(), reason: "missed deposit" }))).toBe("ADMIN_SUDO_REQUIRED");
    expect(await t.owner`select id from adjustments`).toEqual([]);
  });

  it("deciding needs a fresh passkey check, before an expiry is even recorded", async () => {
    const serial = await propose();
    expect(code(await decideAdjustment(deps(), lapsed(CHECKER_A), { serial, decision: "approve", note: "checked" }))).toBe("ADMIN_SUDO_REQUIRED");
    expect(code(await decideAdjustment(deps(), lapsed(CHECKER_A), { serial, decision: "reject", note: "no" }))).toBe("ADMIN_SUDO_REQUIRED");
    clock.advance(8 * DAY);
    expect(code(await decideAdjustment(deps(), lapsed(CHECKER_A), { serial, decision: "reject", note: "no" }))).toBe("ADMIN_SUDO_REQUIRED");
    expect(await row(serial)).toMatchObject({ status: "proposed" });
    expect(await audits()).toHaveLength(1);
  });
});
