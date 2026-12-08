import { newId } from "@settle/contracts";
import type { NewContactChange } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { testCipher, useTestDb } from "../test/index.js";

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
      id: a.id, userId: null, bankAccountId: null, step: "bank", identityTries: 0, documentCheckId: null, newContact: null,
      codeHmac: null, codeExpiresAt: null, codeAttempts: 0, expiresAt: at(30 * MIN), createdAt: NOW,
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

  it("are purged 30 days after they expire by the retention loop's purgeBatch", async () => {
    await attempt({ expiresAt: at(-31 * 24 * 60 * MIN) });
    await attempt({ expiresAt: at(-29 * 24 * 60 * MIN) });
    expect(await t.uow.run((r) => r.ops.purgeBatch("recovery_attempts", at(-30 * 24 * 60 * MIN), 100))).toBe(1);
    expect(await t.owner`select count(*)::int as n from recovery_attempts`).toEqual([{ n: 1 }]);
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
      notMeExpiresAt: c.notMeExpiresAt, holdUntil: c.holdUntil, createdAt: NOW, undoneAt: null,
    };
    expect(await t.uow.run((r) => r.recovery.contactChangeByToken(c.notMeTokenSha256))).toEqual(expected);
    expect(await t.uow.run((r) => r.recovery.contactChangeById(c.id))).toEqual(expected);
    expect(await t.uow.run((r) => r.recovery.contactChangeByToken("nope"))).toBeNull();
    expect(await t.uow.run((r) => r.recovery.markUndone(c.id, at(MIN)))).toBe(true);
    expect(await t.uow.run((r) => r.recovery.markUndone(c.id, at(2 * MIN)))).toBe(false);
    expect(await t.uow.run((r) => r.recovery.contactChangeById(c.id))).toMatchObject({ undoneAt: at(MIN) });
    await expect(t.db.$client`update contact_changes set user_id = ${BOB}`).rejects.toThrow(/permission denied/);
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
});
