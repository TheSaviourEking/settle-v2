import { createFakeBanks, createFakeNotifier, FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { randomBytes, randomInt } from "node:crypto";
import { describe, expect, it } from "vitest";
import { requestCode, verifyCode, type Contact, type IdentityDeps } from "./codes.js";
import { resolveSession } from "./sessions.js";
import { signUp, titleCase, type SignUpDeps } from "./signup.js";

const t = useTestDb();
const START = new Date("2026-11-16T10:00:00Z");
const MIN = 60_000;
const verifyIn = { ip: "1.1.1.1", userAgent: "test", device: "d".repeat(43) };
const bank = { bankCode: "058", accountNumber: "0123456789", ip: "1.1.1.1", userAgent: "test" };

function setup() {
  const clock = new FixedClock(START);
  const notifier = createFakeNotifier();
  const random = {
    bytes: (n: number) => new Uint8Array(randomBytes(n)),
    digits: (n: number) => Array.from({ length: n }, () => String(randomInt(10))).join(""),
  };
  const deps: IdentityDeps & SignUpDeps = { uow: t.uow, clock, notifier, pepper: "test-pepper", random, banks: createFakeBanks() };
  return { clock, notifier, deps };
}

async function ticketFor(
  s: ReturnType<typeof setup>,
  contact: Contact,
): Promise<string> {
  await requestCode(s.deps, { contact, ip: "2.2.2.2" });
  const code = await s.notifier.lastCode(contact.value);
  if (!code) throw new Error("no code");
  const r = await verifyCode(s.deps, { contact, code, ...verifyIn });
  if (r.kind !== "ok" || r.value.kind !== "signup") throw new Error("expected ticket");
  return r.value.ticket;
}

const count = async (table: string): Promise<number> => {
  const [row] = await t.owner.unsafe<{ n: number }[]>(`select count(*)::int as n from ${table}`);
  return row?.n ?? -1;
};

/** One sign-up queues each of these exactly once. */
const queuedTopics = async (): Promise<string[]> => (await t.owner<{ topic: string }[]>`select topic from outbox order by topic`).map((r) => r.topic);

describe("signUp", () => {
  it("uses the bank's name, not the client's, and provisions everything in one go", async () => {
    const s = setup();
    const contact: Contact = { kind: "email", value: "ada@example.com" };
    const ticket = await ticketFor(s, contact);
    const r = await signUp(s.deps, { ticket, username: "Ada_O", ...bank });
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    const [u] = await t.owner<{ id: string; username: string; display_name: string; wallet_status: string }[]>`select * from users`;
    expect(u).toMatchObject({ id: r.value.userId, username: "ada_o", display_name: "Ada Okonkwo", wallet_status: "pending" });
    const [b] = await t.owner<{ account_name: string; verified: boolean; user_id: string }[]>`select * from bank_accounts`;
    expect(b).toMatchObject({ account_name: "ADA OKONKWO", verified: true, user_id: r.value.userId });
    const [c] = await t.owner<{ user_id: string }[]>`select * from contacts where kind='email' and value='ada@example.com'`;
    expect(c?.user_id).toBe(r.value.userId);
    const [a] = await t.owner<{ kind: string }[]>`select kind from ledger_accounts where key = ${`user:${r.value.userId}:available`}`;
    expect(a?.kind).toBe("user_available");
    const queued = await t.owner<{ topic: string; key: string }[]>`select topic, key from outbox where topic = 'wallet.provision'`;
    expect(queued).toEqual([{ topic: "wallet.provision", key: `user:${r.value.userId}` }]);
    expect(await resolveSession(s.deps, r.value.token)).toMatchObject({ userId: r.value.userId });
    const [pp] = await t.owner<Record<string, unknown>[]>`select * from public_profiles`;
    expect(pp).toMatchObject({ username: "ada_o", display_name: "Ada Okonkwo", verified_bank: true });
    expect(new Date(String(pp?.member_since)).toISOString()).toBe("2026-11-01T00:00:00.000Z");
  });

  it("sign-up queues one welcome, in the sign-up transaction, with ids only", async () => {
    const s = setup();
    const ticket = await ticketFor(s, { kind: "email", value: "ada@example.com" });
    const welcomes = () => t.owner<{ key: string; payload: unknown }[]>`select key, payload from outbox where topic = 'notify.account'`;
    // A sign-up that rolls back after the user row would leave no welcome behind.
    await t.owner`insert into users (id, username, display_name) values ('0192f0a0-0000-7000-8000-000000000009', 'taken', 'T')`;
    expect(await signUp(s.deps, { ticket, username: "taken", ...bank })).toMatchObject({ kind: "rejected", code: "USERNAME_TAKEN" });
    expect(await welcomes()).toEqual([]);
    const r = await signUp(s.deps, { ticket, username: "ada", ...bank });
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    expect(await welcomes()).toEqual([{ key: `welcome:${r.value.userId}`, payload: { template: "welcome", userId: r.value.userId } }]);
  });

  it("unresolvable account is BANK_ACCOUNT_UNRESOLVED and creates nothing", async () => {
    const s = setup();
    const ticket = await ticketFor(s, { kind: "email", value: "ada@example.com" });
    const r = await signUp(s.deps, { ticket, username: "ada", ...bank, accountNumber: "1111111111" });
    expect(r).toMatchObject({ kind: "rejected", code: "BANK_ACCOUNT_UNRESOLVED" });
    expect(await signUp(s.deps, { ticket, username: "ada", ...bank, accountNumber: "0000000000" })).toMatchObject({
      kind: "rejected",
      code: "PROVIDER_UNAVAILABLE",
    });
    for (const tb of ["users", "contacts", "bank_accounts", "sessions", "outbox"]) expect(await count(tb)).toBe(0);
    // The ticket was not spent: a retry with a good account works.
    expect((await signUp(s.deps, { ticket, username: "ada", ...bank })).kind).toBe("ok");
  });

  it("invalid username is USERNAME_INVALID", async () => {
    const s = setup();
    const ticket = await ticketFor(s, { kind: "email", value: "ada@example.com" });
    expect(await signUp(s.deps, { ticket, username: "settle", ...bank })).toMatchObject({
      kind: "rejected",
      code: "USERNAME_INVALID",
    });
  });

  it("ticket can be used once, and not after it expires", async () => {
    const s = setup();
    const ticket = await ticketFor(s, { kind: "email", value: "ada@example.com" });
    expect((await signUp(s.deps, { ticket, username: "ada", ...bank })).kind).toBe("ok");
    expect(await signUp(s.deps, { ticket, username: "ada2", ...bank })).toMatchObject({ kind: "rejected", code: "CODE_INVALID" });
    const t2 = await ticketFor(s, { kind: "email", value: "bob@example.com" });
    s.clock.advance(30 * MIN);
    expect(await signUp(s.deps, { ticket: t2, username: "bob", ...bank })).toMatchObject({ kind: "rejected", code: "CODE_INVALID" });
    expect(await signUp(s.deps, { ticket: "bogus", username: "bob", ...bank })).toMatchObject({ kind: "rejected", code: "CODE_INVALID" });
    expect(await count("users")).toBe(1);
  });

  it("taken username is USERNAME_TAKEN and the ticket stays usable", async () => {
    const s = setup();
    const t1 = await ticketFor(s, { kind: "email", value: "ada@example.com" });
    const t2 = await ticketFor(s, { kind: "email", value: "bob@example.com" });
    expect((await signUp(s.deps, { ticket: t1, username: "ada", ...bank })).kind).toBe("ok");
    expect(await signUp(s.deps, { ticket: t2, username: "ADA", ...bank })).toMatchObject({ kind: "rejected", code: "USERNAME_TAKEN" });
    expect((await signUp(s.deps, { ticket: t2, username: "bob", ...bank })).kind).toBe("ok");
  });

  it("concurrent sign-up with same username yields one user", async () => {
    const s = setup();
    const tickets = await Promise.all(
      Array.from({ length: 10 }, (_, i) => ticketFor(s, { kind: "email", value: `u${i}@example.com` })),
    );
    const rs = await Promise.all(tickets.map((ticket) => signUp(s.deps, { ticket, username: "ada", ...bank })));
    expect(rs.filter((r) => r.kind === "ok")).toHaveLength(1);
    expect(rs.filter((r) => r.kind === "rejected" && r.code === "USERNAME_TAKEN")).toHaveLength(9);
    for (const tb of ["users", "contacts", "bank_accounts", "sessions"]) expect(await count(tb)).toBe(1);
    expect(await queuedTopics()).toEqual(["notify.account", "wallet.provision"]);
    expect(await count("ledger_accounts")).toBe(1);
  });

  it("same contact signing up twice through two tickets yields one account", async () => {
    const s = setup();
    const contact: Contact = { kind: "email", value: "ada@example.com" };
    const t1 = await ticketFor(s, contact);
    const t2 = await ticketFor(s, contact);
    const rs = await Promise.all([
      signUp(s.deps, { ticket: t1, username: "ada1", ...bank }),
      signUp(s.deps, { ticket: t2, username: "ada2", ...bank }),
    ]);
    expect(rs.filter((r) => r.kind === "ok")).toHaveLength(1);
    expect(rs.filter((r) => r.kind === "rejected" && r.code === "CONFLICT")).toHaveLength(1);
    for (const tb of ["users", "contacts", "bank_accounts", "sessions"]) expect(await count(tb)).toBe(1);
    expect(await queuedTopics()).toEqual(["notify.account", "wallet.provision"]);
  });

  it("makes no bank call for a bogus ticket or a malformed bank account", async () => {
    const s = setup();
    let calls = 0;
    const inner = createFakeBanks();
    const deps: IdentityDeps & SignUpDeps = {
      ...s.deps,
      banks: { banks: inner.banks, resolveAccount: (x) => (calls++, inner.resolveAccount(x)) },
    };
    expect(await signUp(deps, { ticket: "bogus", username: "ada", ...bank })).toMatchObject({ kind: "rejected", code: "CODE_INVALID" });
    const ticket = await ticketFor(s, { kind: "email", value: "ada@example.com" });
    for (const accountNumber of ["123", "01234567890", "012345678a", " 123456789"]) {
      expect(await signUp(deps, { ticket, username: "ada", ...bank, accountNumber })).toMatchObject({ kind: "rejected", code: "VALIDATION" });
    }
    for (const bankCode of ["58", "1234567", "05a", ""]) {
      expect(await signUp(deps, { ticket, username: "ada", ...bank, bankCode })).toMatchObject({ kind: "rejected", code: "VALIDATION" });
    }
    s.clock.advance(31 * MIN);
    expect(await signUp(deps, { ticket, username: "ada", ...bank })).toMatchObject({ kind: "rejected", code: "CODE_INVALID" });
    expect(calls).toBe(0);
    const t2 = await ticketFor(s, { kind: "email", value: "bob@example.com" });
    expect((await signUp(deps, { ticket: t2, username: "bob", ...bank })).kind).toBe("ok");
    expect(calls).toBe(1);
  });

  it("an existing account for the contact is CONFLICT, even with a taken username", async () => {
    const s = setup();
    const contact: Contact = { kind: "email", value: "ada@example.com" };
    const t1 = await ticketFor(s, contact);
    const t2 = await ticketFor(s, contact);
    expect((await signUp(s.deps, { ticket: t1, username: "ada", ...bank })).kind).toBe("ok");
    expect(await signUp(s.deps, { ticket: t2, username: "ada", ...bank })).toMatchObject({ kind: "rejected", code: "CONFLICT" });
  });
});

describe("titleCase", () => {
  it.each([
    ["ADA OKONKWO", "Ada Okonkwo"],
    ["O'BRIEN", "O'Brien"],
    ["ADA-OBI", "Ada-Obi"],
    ["  ADA   OKONKWO ", "Ada Okonkwo"],
  ])("%j -> %j", (raw, want) => {
    expect(titleCase(raw)).toBe(want);
  });
});
