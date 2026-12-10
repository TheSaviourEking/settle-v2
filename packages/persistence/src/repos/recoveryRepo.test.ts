import { newId } from "@settle/contracts";
import type { NewContactChange } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../db.js";
import { createUnitOfWork } from "../uow.js";
import { testCipher, useTestDb } from "../test/index.js";
import { recoveryBankKey } from "./recoveryRepo.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-12-08T10:00:00Z");
const MIN = 60_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada'), (${BOB}, 'bob', 'Bob')`;
});

async function dbError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const cause = (e as { cause?: { message?: string } }).cause;
    return cause?.message ?? (e as Error).message;
  }
  throw new Error("expected the database to refuse");
}

async function attempt(over: { expiresAt?: Date; createdAt?: Date } = {}): Promise<{ id: string; sha: string }> {
  const a = { id: newId(), tokenSha256: `sha-${newId()}`, expiresAt: over.expiresAt ?? at(30 * MIN), createdAt: over.createdAt ?? NOW };
  await t.uow.run((r) => r.recovery.insertAttempt(a));
  return { id: a.id, sha: a.tokenSha256 };
}

async function documentCheck(status: "pending" | "review" | "rejected"): Promise<string> {
  const id = newId();
  await t.uow.run((r) => r.compliance.insertCheck({
    id, userId: null, purpose: "recovery", kind: "document", number: null, providerRef: `doc_${id}`, status, createdAt: NOW,
    decidedAt: status === "rejected" ? NOW : null, pairCheckId: null, confirmVerdict: null,
  }));
  return id;
}

const change = (over: Partial<NewContactChange> = {}): NewContactChange => ({
  id: newId(),
  userId: ADA,
  attemptId: newId(),
  oldContacts: [{ kind: "email", value: "ada@old.example" }, { kind: "phone", value: "+2348011111111" }],
  newContact: { kind: "email", value: "ada@new.example" },
  notMeTokenSha256: `nm-${newId()}`,
  notMeExpiresAt: at(30 * 24 * 60 * MIN),
  holdUntil: at(24 * 60 * MIN),
  createdAt: NOW,
  ...over,
});

describe("recovery attempts", () => {
  it("a new attempt starts at bank with no user and reads back by token and by id", async () => {
    const a = await attempt();
    const expected = {
      id: a.id, userId: null, bankAccountId: null, bankKey: null, step: "bank", identityTries: 0, identityPassedAt: null, documentCheckId: null, newContact: null,
      codeHmac: null, codeExpiresAt: null, codeAttempts: 0, expiresAt: at(30 * MIN), createdAt: NOW, releasedAt: null,
    };
    expect(await t.uow.run((r) => r.recovery.attemptByToken(a.sha, NOW))).toEqual(expected);
    expect(await t.uow.run((r) => r.recovery.attemptByTokenForUpdate(a.sha, NOW))).toEqual(expected);
    expect(await t.uow.run((r) => r.recovery.attemptById(a.id))).toEqual(expected);
    expect(await t.uow.run((r) => r.recovery.attemptByToken("nope", NOW))).toBeNull();
    expect(await t.uow.run((r) => r.recovery.attemptById(newId()))).toBeNull();
  });

  it("attemptByToken ignores expired attempts", async () => {
    const a = await attempt({ expiresAt: at(MIN) });
    expect(await t.uow.run((r) => r.recovery.attemptByToken(a.sha, at(MIN - 1)))).not.toBeNull();
    expect(await t.uow.run((r) => r.recovery.attemptByToken(a.sha, at(MIN)))).toBeNull();
    expect(await t.uow.run((r) => r.recovery.attemptByTokenForUpdate(a.sha, at(MIN)))).toBeNull();
    // The worker still finds it by id after the cookie's time.
    expect(await t.uow.run((r) => r.recovery.attemptById(a.id))).not.toBeNull();
  });

  it("advanceAttempt moves only from the expected step, seals the new contact, and a dead attempt is gone", async () => {
    const a = await attempt();
    await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA", verified: true, now: NOW }));
    const [{ id: account } = { id: "" }] = await t.owner<{ id: string }[]>`select id from bank_accounts`;
    expect(await t.uow.run((r) => r.recovery.advanceAttempt(a.id, "identity", { step: "contact" }))).toBe(false);
    expect(await t.uow.run((r) => r.recovery.advanceAttempt(a.id, "bank", { step: "identity", userId: ADA, bankAccountId: account }))).toBe(true);
    expect(await t.uow.run((r) => r.recovery.advanceAttempt(a.id, "identity", { identityTries: 1 }))).toBe(true);
    const contact = { kind: "phone" as const, value: "+2348099999999" };
    expect(await t.uow.run((r) => r.recovery.advanceAttempt(a.id, ["contact", "identity"], {
      step: "verify", newContact: contact, codeHmac: "h", codeExpiresAt: at(10 * MIN), codeAttempts: 0,
    }))).toBe(true);
    expect(await t.uow.run((r) => r.recovery.attemptById(a.id))).toMatchObject({
      userId: ADA, bankAccountId: account, step: "verify", identityTries: 1, newContact: contact, codeHmac: "h", codeExpiresAt: at(10 * MIN),
    });
    const [row] = await t.owner<{ new_contact_value_sealed: string }[]>`select new_contact_value_sealed from recovery_attempts`;
    expect(row?.new_contact_value_sealed).not.toContain("8099999999");
    expect(testCipher().open(row?.new_contact_value_sealed ?? "", "recovery_attempts.new_contact")).toBe(contact.value);
    // The resolved user is set once.
    expect(await dbError(t.uow.run((r) => r.recovery.advanceAttempt(a.id, "verify", { userId: BOB })))).toMatch(/set once/);
    expect(await t.uow.run((r) => r.recovery.advanceAttempt(a.id, "verify", { step: "dead" }))).toBe(true);
    expect(await t.uow.run((r) => r.recovery.attemptByToken(a.sha, NOW))).toBeNull();
    await expect(t.db.$client`update recovery_attempts set token_sha256 = 'x'`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`update recovery_attempts set expires_at = now()`).rejects.toThrow(/permission denied/);
  });

  it("are purged 30 days after they expire, except one still waiting on an undecided document", async () => {
    const DAY = 24 * 60 * MIN;
    const old = await attempt({ expiresAt: at(-31 * DAY) });
    const recent = await attempt({ expiresAt: at(-29 * DAY) });
    const waiting = await attempt({ expiresAt: at(-31 * DAY) });
    const decided = await attempt({ expiresAt: at(-31 * DAY) });
    for (const [a, status] of [[waiting, "review"], [decided, "rejected"]] as const) {
      const checkId = await documentCheck(status);
      await t.owner`update recovery_attempts set step = 'awaiting_review', document_check_id = ${checkId} where id = ${a.id}`;
    }
    expect(await t.uow.run((r) => r.ops.purgeBatch("recovery_attempts", at(-30 * DAY), 100))).toBe(2);
    const left = (await t.owner<{ id: string }[]>`select id from recovery_attempts`).map((r) => r.id).sort();
    expect(left).toEqual([recent.id, waiting.id].sort());
    expect(left).not.toContain(old.id);
    expect(left).not.toContain(decided.id);
  });

  it("holds the attempt's row for the rest of the transaction (attemptByTokenForUpdate)", async () => {
    const a = await attempt();
    await t.uow.run(async (r) => {
      expect(await r.recovery.attemptByTokenForUpdate(a.sha, NOW)).not.toBeNull();
      await expect(t.owner`select id from recovery_attempts where id = ${a.id} for update nowait`).rejects.toThrow(/could not obtain lock/);
    });
    // Released at commit.
    expect(await t.owner`select id from recovery_attempts where id = ${a.id} for update nowait`).toHaveLength(1);
  });

  it("two identity tries at once are both counted", async () => {
    const a = await attempt();
    await t.owner`update recovery_attempts set step = 'identity' where id = ${a.id}`;
    const tryOnce = () =>
      t.uow.run(async (r) => {
        const cur = await r.recovery.attemptByTokenForUpdate(a.sha, NOW);
        if (!cur) throw new Error("no attempt");
        await new Promise((res) => setTimeout(res, 50)); // widen the read-to-write window
        expect(await r.recovery.advanceAttempt(a.id, "identity", { identityTries: cur.identityTries + 1 })).toBe(true);
      });
    await Promise.all([tryOnce(), tryOnce()]);
    expect((await t.uow.run((r) => r.recovery.attemptById(a.id)))?.identityTries).toBe(2);
  });

  it("finds the attempt that owns a document check, expired or not; a check belongs to one attempt", async () => {
    const a = await attempt({ expiresAt: at(-MIN) });
    const checkId = await documentCheck("pending");
    expect(await t.uow.run((r) => r.recovery.attemptByDocumentCheck(checkId))).toBeNull();
    expect(await t.uow.run((r) => r.recovery.advanceAttempt(a.id, "bank", { documentCheckId: checkId }))).toBe(true);
    expect((await t.uow.run((r) => r.recovery.attemptByDocumentCheck(checkId)))?.id).toBe(a.id);
    const b = await attempt();
    expect(await dbError(t.uow.run((r) => r.recovery.advanceAttempt(b.id, "bank", { documentCheckId: checkId })))).toMatch(/duplicate key/);
    expect(await t.uow.run((r) => r.recovery.attemptByDocumentCheck(newId()))).toBeNull();
  });

  it("records when identity passed, once", async () => {
    const a = await attempt();
    expect(await t.uow.run((r) => r.recovery.advanceAttempt(a.id, "bank", { identityPassedAt: NOW }))).toBe(true);
    expect((await t.uow.run((r) => r.recovery.attemptById(a.id)))?.identityPassedAt).toEqual(NOW);
    for (const q of [t.owner, t.db.$client]) {
      await expect(q`update recovery_attempts set identity_passed_at = null where id = ${a.id}`).rejects.toThrow(/set once/);
    }
  });

  it("awaitingCompletion lists attempts at awaiting_review that passed identity or hold an approved document, oldest first", async () => {
    const make = async (o: { createdAt: Date; step: "awaiting_review" | "verify" | "done" | "contact"; passed?: boolean; doc?: "approved" | "pending" | "rejected"; expired?: boolean }) => {
      const a = await attempt({ createdAt: o.createdAt, ...(o.expired ? { expiresAt: at(-MIN) } : {}) });
      const documentCheckId = o.doc ? newId() : null;
      if (o.doc && documentCheckId) {
        const decidedAt = o.doc === "pending" ? null : NOW;
        await t.uow.run((r) => r.compliance.insertCheck({
          id: documentCheckId, userId: ADA, purpose: "recovery", kind: "document", number: null, providerRef: `doc_${documentCheckId}`, status: o.doc ?? "pending",
          createdAt: NOW, decidedAt, pairCheckId: null, confirmVerdict: null,
        }));
      }
      const patch = { userId: ADA, step: o.step, documentCheckId, ...(o.passed ? { identityPassedAt: NOW } : {}) };
      expect(await t.uow.run((r) => r.recovery.advanceAttempt(a.id, "bank", patch))).toBe(true);
      return a.id;
    };
    const passed = await make({ createdAt: at(2 * MIN), step: "awaiting_review", passed: true });
    // Past the cookie's 30 minutes: the normal document case, still listed.
    const expired = await make({ createdAt: at(-60 * MIN), step: "awaiting_review", doc: "approved", expired: true });
    const approved = await make({ createdAt: at(MIN), step: "awaiting_review", doc: "approved" });
    await make({ createdAt: NOW, step: "awaiting_review", doc: "pending" });
    await make({ createdAt: NOW, step: "awaiting_review", doc: "rejected" });
    await make({ createdAt: NOW, step: "verify", passed: true });
    await make({ createdAt: NOW, step: "contact", doc: "approved" });
    await make({ createdAt: NOW, step: "done", passed: true });
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(10))).toEqual([expired, approved, passed]);
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(1))).toEqual([expired]);
  });

  it("awaitingCompletion lists a frozen user's attempts after every other, oldest first within each", async () => {
    const make = async (userId: string, createdAt: Date) => {
      const a = await attempt({ createdAt });
      expect(await t.uow.run((r) => r.recovery.advanceAttempt(a.id, "bank", { userId, step: "awaiting_review", identityPassedAt: NOW }))).toBe(true);
      return a.id;
    };
    const adaOld = await make(ADA, at(-2 * MIN));
    const adaNew = await make(ADA, at(2 * MIN));
    const bob = await make(BOB, NOW);
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(10))).toEqual([adaOld, bob, adaNew]);
    await t.uow.run((r) => r.accounts.setFrozen(ADA, NOW));
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(10))).toEqual([bob, adaOld, adaNew]);
    expect(await t.uow.run((r) => r.recovery.awaitingCompletion(1))).toEqual([bob]);
  });

  it("attemptSummariesOf lists a user's attempts at the given steps with their route; endAttemptsOf moves them to dead", async () => {
    const make = async (userId: string, step: "identity" | "contact" | "verify" | "awaiting_review" | "done", createdAt: Date, doc = false) => {
      const a = await attempt({ createdAt });
      const documentCheckId = doc ? await documentCheck("pending") : null;
      expect(await t.uow.run((r) => r.recovery.advanceAttempt(a.id, "bank", { userId, step, documentCheckId }))).toBe(true);
      return a.id;
    };
    const verify = await make(ADA, "verify", NOW);
    const doc = await make(ADA, "awaiting_review", at(MIN), true);
    const ident = await make(ADA, "awaiting_review", at(-MIN));
    const done = await make(ADA, "done", NOW);
    const bobs = await make(BOB, "awaiting_review", NOW);
    expect(await t.uow.run((r) => r.recovery.attemptSummariesOf(ADA, ["awaiting_review"]))).toEqual([
      { id: ident, step: "awaiting_review", createdAt: at(-MIN), route: "identity" },
      { id: doc, step: "awaiting_review", createdAt: at(MIN), route: "document" },
    ]);
    expect(await t.uow.run((r) => r.recovery.attemptSummariesOf(ADA, []))).toEqual([]);
    expect(await t.uow.run((r) => r.recovery.endAttemptsOf(ADA, ["identity", "contact", "verify", "awaiting_review"]))).toBe(3);
    const steps = await t.owner<{ id: string; step: string }[]>`select id, step from recovery_attempts`;
    const stepOf = (id: string) => steps.find((s) => s.id === id)?.step;
    expect([verify, doc, ident].map(stepOf)).toEqual(["dead", "dead", "dead"]);
    expect([done, bobs].map(stepOf)).toEqual(["done", "awaiting_review"]);
    expect(await t.uow.run((r) => r.recovery.endAttemptsOf(ADA, ["awaiting_review"]))).toBe(0);
  });

  it("released_at is the owner's only: the app role cannot set it", async () => {
    const a = await attempt();
    expect(await t.uow.run((r) => r.recovery.advanceAttempt(a.id, "bank", { userId: ADA, step: "awaiting_review" }))).toBe(true);
    await expect(t.db.$client`update recovery_attempts set released_at = now() where id = ${a.id}`).rejects.toThrow(/permission denied/);
    await t.owner`update recovery_attempts set released_at = ${NOW.toISOString()} where id = ${a.id}`;
    expect((await t.uow.run((r) => r.recovery.attemptById(a.id)))?.releasedAt).toEqual(NOW);
  });

  it("releaseAttempt marks one attempt at awaiting_review released, once, and only as the owner", async () => {
    const [a, b, c] = [await attempt(), await attempt(), await attempt()];
    await t.uow.run(async (r) => {
      await r.recovery.advanceAttempt(a.id, "bank", { userId: ADA, step: "awaiting_review" });
      await r.recovery.advanceAttempt(b.id, "bank", { userId: ADA, step: "awaiting_review" });
      await r.recovery.advanceAttempt(c.id, "bank", { userId: ADA, step: "dead" });
    });
    await expect(t.uow.run((r) => r.recovery.releaseAttempt(a.id, NOW))).rejects.toThrow();
    const ownerDb = createDb(t.ownerUrl, { max: 1 });
    try {
      const silent = { info: () => {}, warn: () => {}, error: () => {}, child: () => silent };
      const owner = createUnitOfWork(ownerDb, { cipher: testCipher(), log: silent });
      expect(await owner.run((r) => r.recovery.releaseAttempt(a.id, NOW))).toBe(true);
      // Set once, only at awaiting_review, and a malformed id is no attempt.
      expect(await owner.run((r) => r.recovery.releaseAttempt(a.id, at(MIN)))).toBe(false);
      expect(await owner.run((r) => r.recovery.releaseAttempt(c.id, NOW))).toBe(false);
      expect(await owner.run((r) => r.recovery.releaseAttempt("not-an-id", NOW))).toBe(false);
    } finally {
      await ownerDb.$client.end();
    }
    const released = await t.owner<{ id: string; released_at: Date | null }[]>`select id, released_at from recovery_attempts`;
    const of = (id: string) => released.find((x) => x.id === id)?.released_at;
    expect([of(a.id), of(b.id), of(c.id)]).toEqual([NOW, null, null]);
  });

  it("recoveryBankKey is the key the bank step stores", async () => {
    const a = await attempt();
    const bank = { bankCode: "058", accountNumber: "0123456789" };
    await t.uow.run((r) => r.recovery.advanceAttempt(a.id, "bank", { step: "identity", bank }));
    const stored = (await t.uow.run((r) => r.recovery.attemptById(a.id)))?.bankKey;
    expect(recoveryBankKey(testCipher(), bank.bankCode, bank.accountNumber)).toBe(stored);
    expect(recoveryBankKey(testCipher(), "058", "0123456780")).not.toBe(stored);
    expect(recoveryBankKey(testCipher(), "044", bank.accountNumber)).not.toBe(stored);
  });

  it("the open-attempts-by-user index exists", async () => {
    const [row] = await t.owner<{ def: string }[]>`select indexdef as def from pg_indexes where indexname = 'recovery_attempts_open_by_user_idx'`;
    expect(row?.def).toMatch(/\(user_id\) WHERE/);
  });

  it("the step-1 bank key is the bank code and the number's blind index, set once, never the number", async () => {
    const a = await attempt();
    const b = await attempt();
    const bank = { bankCode: "058", accountNumber: "0123456789" };
    expect(await t.uow.run((r) => r.recovery.advanceAttempt(a.id, "bank", { step: "identity", bank }))).toBe(true);
    expect(await t.uow.run((r) => r.recovery.advanceAttempt(b.id, "bank", { step: "identity", bank }))).toBe(true);
    const key = (await t.uow.run((r) => r.recovery.attemptById(a.id)))?.bankKey;
    expect(key).toMatch(/^058:/);
    expect(key).not.toContain("0123456789");
    expect((await t.uow.run((r) => r.recovery.attemptById(b.id)))?.bankKey).toBe(key);
    for (const q of [t.owner, t.db.$client]) {
      await expect(q`update recovery_attempts set bank_key = 'other' where id = ${a.id}`).rejects.toThrow(/set once/);
      await expect(q`update recovery_attempts set bank_key = null where id = ${a.id}`).rejects.toThrow(/set once/);
    }
  });

  it("the resolved bank account is set once, for the owner and the app role", async () => {
    const a = await attempt();
    await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA", verified: true, now: NOW }));
    await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "044", accountNumber: "0123456789", accountName: "ADA", verified: true, now: NOW }));
    const [x, y] = (await t.owner<{ id: string }[]>`select id from bank_accounts order by bank_code desc`).map((r) => r.id);
    expect(await t.uow.run((r) => r.recovery.advanceAttempt(a.id, "bank", { bankAccountId: x ?? null }))).toBe(true);
    for (const q of [t.owner, t.db.$client]) {
      await expect(q`update recovery_attempts set bank_account_id = ${y ?? null} where id = ${a.id}`).rejects.toThrow(/set once/);
      await expect(q`update recovery_attempts set bank_account_id = null where id = ${a.id}`).rejects.toThrow(/set once/);
    }
  });
});

describe("bankAccountOwners", () => {
  it("finds every owner of a bank code and number, by blind index", async () => {
    await t.uow.run(async (r) => {
      await r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA OKONKWO", verified: true, now: NOW });
      await r.accounts.insertBankAccount({ userId: BOB, bankCode: "058", accountNumber: "0123456789", accountName: "BOB", verified: false, now: NOW });
      await r.accounts.insertBankAccount({ userId: BOB, bankCode: "044", accountNumber: "0123456789", accountName: "BOB", verified: true, now: NOW });
    });
    const owners = await t.uow.run((r) => r.recovery.bankAccountOwners("058", "0123456789"));
    expect(owners.every((o) => /^[0-9a-f-]{36}$/.test(o.bankAccountId))).toBe(true);
    expect(owners.map((o) => ({ userId: o.userId, accountName: o.accountName, verified: o.verified })).sort((a, b) => a.userId.localeCompare(b.userId))).toEqual([
      { userId: ADA, accountName: "ADA OKONKWO", verified: true },
      { userId: BOB, accountName: "BOB", verified: false },
    ]);
    expect(await t.uow.run((r) => r.recovery.bankAccountOwners("058", "0000000000"))).toEqual([]);
  });
});

describe("contact changes", () => {
  it("reads back opened by token and by id; one change per attempt; undone once", async () => {
    const c = change();
    expect(await t.uow.run((r) => r.recovery.insertContactChange(c))).toBe(true);
    expect(await t.uow.run((r) => r.recovery.insertContactChange({ ...c, id: newId(), notMeTokenSha256: "other" }))).toBe(false);
    const expected = {
      id: c.id, userId: ADA, attemptId: c.attemptId, oldContacts: c.oldContacts, newContact: c.newContact,
      notMeTokenSha256: c.notMeTokenSha256, notMeExpiresAt: c.notMeExpiresAt, holdUntil: c.holdUntil, createdAt: NOW, undoneAt: null,
    };
    expect(await t.uow.run((r) => r.recovery.contactChangeByToken(c.notMeTokenSha256))).toEqual(expected);
    expect(await t.uow.run((r) => r.recovery.contactChangeById(c.id))).toEqual(expected);
    expect(await t.uow.run((r) => r.recovery.contactChangeByToken("nope"))).toBeNull();
    expect(await t.uow.run((r) => r.recovery.markUndone(c.id, at(MIN)))).toBe(true);
    expect(await t.uow.run((r) => r.recovery.markUndone(c.id, at(2 * MIN)))).toBe(false);
    expect(await t.uow.run((r) => r.recovery.contactChangeById(c.id))).toMatchObject({ undoneAt: at(MIN) });
    await expect(t.db.$client`update contact_changes set user_id = ${BOB}`).rejects.toThrow(/permission denied/);
    for (const q of [t.owner, t.db.$client]) {
      await expect(q`update contact_changes set undone_at = null where id = ${c.id}`).rejects.toThrow(/set once/);
      await expect(q`update contact_changes set undone_at = ${at(5 * MIN).toISOString()} where id = ${c.id}`).rejects.toThrow(/set once/);
    }
    await expect(t.db.$client`delete from contact_changes`).rejects.toThrow(/permission denied/);
  });

  it("latestContactChange returns the newest change", async () => {
    expect(await t.uow.run((r) => r.recovery.latestContactChange(ADA))).toBeNull();
    const first = change({ createdAt: NOW });
    const second = change({ createdAt: at(MIN) });
    const bobs = change({ userId: BOB, createdAt: at(2 * MIN) });
    await t.uow.run(async (r) => {
      await r.recovery.insertContactChange(second);
      await r.recovery.insertContactChange(first);
      await r.recovery.insertContactChange(bobs);
    });
    expect((await t.uow.run((r) => r.recovery.latestContactChange(ADA)))?.id).toBe(second.id);
  });

  it("lastUndoneAt is when the user's most recently undone change was undone", async () => {
    expect(await t.uow.run((r) => r.recovery.lastUndoneAt(ADA))).toBeNull();
    const a = change();
    const b = change();
    const bobs = change({ userId: BOB });
    await t.uow.run(async (r) => {
      for (const c of [a, b, bobs]) await r.recovery.insertContactChange(c);
    });
    expect(await t.uow.run((r) => r.recovery.lastUndoneAt(ADA))).toBeNull();
    await t.uow.run(async (r) => {
      await r.recovery.markUndone(b.id, at(5 * MIN));
      await r.recovery.markUndone(a.id, at(2 * MIN));
      await r.recovery.markUndone(bobs.id, at(9 * MIN));
    });
    expect(await t.uow.run((r) => r.recovery.lastUndoneAt(ADA))).toEqual(at(5 * MIN));
  });

  it("latestContactChange is newest by id, and with live skips undone changes", async () => {
    // The newer id wins even with an older createdAt: ids are made under the user-row lock.
    const older = change({ createdAt: at(MIN) });
    const newer = change({ createdAt: NOW });
    await t.uow.run(async (r) => {
      await r.recovery.insertContactChange(older);
      await r.recovery.insertContactChange(newer);
    });
    expect((await t.uow.run((r) => r.recovery.latestContactChange(ADA)))?.id).toBe(newer.id);
    expect(await t.uow.run((r) => r.recovery.markUndone(newer.id, NOW))).toBe(true);
    expect((await t.uow.run((r) => r.recovery.latestContactChange(ADA)))?.id).toBe(newer.id);
    expect((await t.uow.run((r) => r.recovery.latestContactChange(ADA, { live: true })))?.id).toBe(older.id);
    expect(await t.uow.run((r) => r.recovery.markUndone(older.id, NOW))).toBe(true);
    expect(await t.uow.run((r) => r.recovery.latestContactChange(ADA, { live: true }))).toBeNull();
  });

  it("liveChangesAfter lists the user's live changes newer by id than the one given, and nothing sealed", async () => {
    const pressed = change({ createdAt: NOW });
    const newer = change({ createdAt: at(MIN) });
    const newest = change({ createdAt: at(2 * MIN) });
    const bobs = change({ userId: BOB, createdAt: at(3 * MIN) });
    await t.uow.run(async (r) => {
      for (const c of [pressed, newer, newest, bobs]) await r.recovery.insertContactChange(c);
      await r.recovery.markUndone(pressed.id, at(4 * MIN));
    });
    expect(await t.uow.run((r) => r.recovery.liveChangesAfter(ADA, pressed.id))).toEqual([
      { id: newer.id, createdAt: at(MIN) },
      { id: newest.id, createdAt: at(2 * MIN) },
    ]);
    await t.uow.run((r) => r.recovery.markUndone(newer.id, at(5 * MIN)));
    expect(await t.uow.run((r) => r.recovery.liveChangesAfter(ADA, pressed.id))).toEqual([{ id: newest.id, createdAt: at(2 * MIN) }]);
    expect(await t.uow.run((r) => r.recovery.liveChangesAfter(ADA, newest.id))).toEqual([]);
    expect(await t.uow.run((r) => r.recovery.liveChangesAfter(ADA, "not-an-id"))).toEqual([]);
  });
});
