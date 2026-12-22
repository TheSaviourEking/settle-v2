import { beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../db.js";
import { createUnitOfWork } from "../uow.js";
import { testCipher, useTestDb } from "../test/index.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-11-18T10:00:00Z");
const bank = (userId: string, accountNumber = "0123456789") => ({
  userId,
  bankCode: "058",
  accountNumber,
  accountName: "ADA OKONKWO",
  verified: true,
  now: NOW,
});

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada'), (${BOB}, 'bob', 'Bob')`;
});

/** The database's own error (drizzle wraps it in "Failed query: ..."). */
async function dbError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const cause = (e as { cause?: { message?: string; constraint_name?: string } }).cause;
    return `${cause?.message ?? (e as Error).message} [${cause?.constraint_name ?? ""}]`;
  }
  throw new Error("expected the database to refuse");
}

describe("bank accounts at rest", () => {
  it("stores no plaintext account number: only the sealed value, the blind index and the last four", async () => {
    await t.uow.run((r) => r.accounts.insertBankAccount(bank(ADA)));
    const rows = await t.owner<Record<string, unknown>[]>`select * from bank_accounts`;
    expect(rows).toHaveLength(1);
    const row = rows[0] ?? {};
    expect(Object.keys(row)).not.toContain("account_number");
    expect(JSON.stringify(row)).not.toContain("0123456789");
    // Hex columns (ids, the blind index) are excluded: hex can contain a run of ten digits by chance.
    const rest = Object.entries(row).filter(([k]) => !["id", "user_id", "account_number_bidx"].includes(k));
    expect(JSON.stringify(rest)).not.toMatch(/\d{10}/);
    expect(row["account_number_last4"]).toBe("6789");
    expect(row["account_number_bidx"]).toBe(testCipher().index("0123456789"));
    expect(testCipher().open(row["account_number_sealed"] as string, "bank_accounts.account_number")).toBe("0123456789");
  });

  it("reads the plaintext number back for the use case", async () => {
    await t.uow.run((r) => r.accounts.insertBankAccount(bank(ADA)));
    expect(await t.uow.run((r) => r.accounts.listBankAccounts(ADA))).toEqual([
      { bankCode: "058", accountNumber: "0123456789", accountName: "ADA OKONKWO", verified: true },
    ]);
    expect(await t.uow.run((r) => r.accounts.listBankAccounts(BOB))).toEqual([]);
  });

  it("refuses a duplicate for the same user, bank and number, but not for another user", async () => {
    await t.uow.run((r) => r.accounts.insertBankAccount(bank(ADA)));
    expect(await dbError(t.uow.run((r) => r.accounts.insertBankAccount(bank(ADA))))).toMatch(
      /duplicate key.*\[bank_accounts_user_id_bank_code_account_number_bidx_key\]/,
    );
    await t.uow.run((r) => r.accounts.insertBankAccount(bank(BOB)));
    await t.uow.run((r) => r.accounts.insertBankAccount(bank(ADA, "0123456780")));
    expect(await t.owner`select count(*)::int as n from bank_accounts`).toEqual([{ n: 3 }]);
  });

  it("keeps public_profiles working off the verified flag", async () => {
    await t.uow.run((r) => r.accounts.insertBankAccount(bank(ADA)));
    const rows = await t.owner<{ username: string; verified_bank: boolean }[]>`
      select username, verified_bank from public_profiles order by username`;
    expect(rows).toEqual([
      { username: "ada", verified_bank: true },
      { username: "bob", verified_bank: false },
    ]);
  });
});

describe("wallet rows", () => {
  const base = "0xabc0000000000000000000000000000000000001";
  const other = "0xabc0000000000000000000000000000000000002";
  const wallet = (addresses: Array<{ chain: "base" | "solana"; address: string }>) => ({
    userId: ADA,
    provider: "fake",
    providerAccountId: "acct-1",
    addresses,
    now: NOW,
  });
  const addresses = () => t.owner<{ chain: string; address: string }[]>`select chain, address from wallet_addresses order by chain`;

  it("re-inserting the same wallet with the same address set is a no-op", async () => {
    const set = [{ chain: "base" as const, address: base }, { chain: "solana" as const, address: "SoLaNa1" }];
    await t.uow.run((r) => r.accounts.insertWallet(wallet(set)));
    await t.uow.run((r) => r.accounts.insertWallet(wallet([...set].reverse())));
    expect(await addresses()).toEqual([{ chain: "base", address: base }, { chain: "solana", address: "SoLaNa1" }]);
  });

  it("refuses a different address set for a stored provider account, and changes nothing", async () => {
    await t.uow.run((r) => r.accounts.insertWallet(wallet([{ chain: "base", address: base }])));
    for (const set of [
      [{ chain: "base" as const, address: other }],
      [{ chain: "base" as const, address: base }, { chain: "solana" as const, address: "SoLaNa1" }],
      [] as Array<{ chain: "base" | "solana"; address: string }>,
    ]) {
      await expect(t.uow.run((r) => r.accounts.insertWallet(wallet(set)))).rejects.toThrow(/address set/i);
    }
    expect(await addresses()).toEqual([{ chain: "base", address: base }]);
  });
});

describe("bank accounts for cash-out", () => {
  it("the public list has id, bank code, name and last four, and never the number", async () => {
    await t.uow.run((r) => r.accounts.insertBankAccount(bank(ADA)));
    await t.uow.run((r) => r.accounts.insertBankAccount({ ...bank(ADA, "0222233334"), accountName: "ADA TWO" }));
    await t.uow.run((r) => r.accounts.insertBankAccount(bank(BOB)));
    const list = await t.uow.run((r) => r.accounts.listBankAccountsPublic(ADA));
    expect(list.map((a) => [a.bankCode, a.accountName, a.last4])).toEqual([["058", "ADA OKONKWO", "6789"], ["058", "ADA TWO", "3334"]]);
    expect(list.every((a) => /^[0-9a-f-]{36}$/.test(a.id))).toBe(true);
    const text = JSON.stringify(list);
    // Ids are random UUIDs whose digits can run to ten by chance: mask them before looking for a number.
    expect(text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")).not.toMatch(/\d{10}/);
    expect(text).not.toContain("0123456789");
    expect(text).not.toContain("0222233334");
    expect(Object.keys(list[0] ?? {}).sort()).toEqual(["accountName", "bankCode", "id", "last4"]);
  });

  it("opens the number only for the owner's own verified account", async () => {
    await t.uow.run((r) => r.accounts.insertBankAccount(bank(ADA)));
    await t.uow.run((r) => r.accounts.insertBankAccount({ ...bank(ADA, "0222233334"), verified: false }));
    const [mine] = await t.owner<{ id: string }[]>`select id from bank_accounts where account_number_last4 = '6789'`;
    const [unverified] = await t.owner<{ id: string }[]>`select id from bank_accounts where account_number_last4 = '3334'`;
    expect(await t.uow.run((r) => r.accounts.bankAccountForPayout(ADA, mine?.id ?? ""))).toEqual({
      id: mine?.id,
      bankCode: "058",
      accountName: "ADA OKONKWO",
      last4: "6789",
      accountNumber: "0123456789",
    });
    expect(await t.uow.run((r) => r.accounts.bankAccountForPayout(BOB, mine?.id ?? ""))).toBeNull();
    expect(await t.uow.run((r) => r.accounts.bankAccountForPayout(ADA, unverified?.id ?? ""))).toBeNull();
    expect(await t.uow.run((r) => r.accounts.bankAccountForPayout(ADA, "0192f0a0-0000-7000-8000-0000000000ff"))).toBeNull();
    // The unverified account is not offered either.
    expect(await t.uow.run((r) => r.accounts.listBankAccountsPublic(ADA))).toHaveLength(1);
  });
});

describe("cash-out profile", () => {
  it("reads tier, wallet status and the money-out lock; null for an unknown user", async () => {
    expect(await t.uow.run((r) => r.accounts.getCashoutProfile(ADA))).toEqual({ tier: 1, walletStatus: "pending", moneyOutLockedUntil: null, frozenAt: null });
    await t.owner`update users set tier = 2, wallet_status = 'ready', money_out_locked_until = ${new Date("2026-11-20T00:00:00Z")} where id = ${ADA}`;
    expect(await t.uow.run((r) => r.accounts.getCashoutProfile(ADA))).toEqual({
      tier: 2,
      walletStatus: "ready",
      moneyOutLockedUntil: new Date("2026-11-20T00:00:00Z"),
      frozenAt: null,
    });
    expect(await t.uow.run((r) => r.accounts.getCashoutProfile("0192f0a0-0000-7000-8000-0000000000ff"))).toBeNull();
  });
});

describe("signedUpAt", () => {
  it("reads when the user signed up; null for an unknown user", async () => {
    const [u] = await t.owner<{ created_at: Date }[]>`select created_at from users where id = ${ADA}`;
    expect(await t.uow.run((r) => r.accounts.signedUpAt(ADA))).toEqual(u?.created_at);
    expect(await t.uow.run((r) => r.accounts.signedUpAt("0192f0a0-0000-7000-8000-0000000000ff"))).toBeNull();
  });
});

describe("getPublicProfile", () => {
  it("returns only the public fields and never reads the bank name", async () => {
    await t.uow.run((r) => r.accounts.insertBankAccount(bank(ADA)));
    const p = await t.uow.run((r) => r.accounts.getPublicProfile("ada"));
    expect(p).toEqual({
      username: "ada",
      displayName: "Ada",
      createdAt: expect.any(Date),
      tier: 1,
      verifiedBank: true,
      showMemberSince: true,
      showPaymentsReceived: true,
      paymentsReceived: 0,
    });
    expect(JSON.stringify(p)).not.toMatch(/058|bank_name|bankName/);
    expect((await t.uow.run((r) => r.accounts.getPublicProfile("bob")))?.verifiedBank).toBe(false);
    expect(await t.uow.run((r) => r.accounts.getPublicProfile("nobody"))).toBeNull();
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    expect((await t.uow.run((r) => r.accounts.getPublicProfile("ada")))?.tier).toBe(2);
  });

  it("counts receipts only when the user shows them", async () => {
    await t.owner`update users set show_payments_received = false where id = ${ADA}`;
    expect((await t.uow.run((r) => r.accounts.getPublicProfile("ada")))?.paymentsReceived).toBeNull();
    await t.owner`update users set show_payments_received = true where id = ${ADA}`;
    expect((await t.uow.run((r) => r.accounts.getPublicProfile("ada")))?.paymentsReceived).toBe(0);
  });

  it("privacy flags read and write", async () => {
    expect(await t.uow.run((r) => r.accounts.getPrivacy(ADA))).toEqual({ showMemberSince: true, showPaymentsReceived: true });
    await t.uow.run((r) => r.accounts.setPrivacy(ADA, { showMemberSince: false }));
    expect(await t.uow.run((r) => r.accounts.getPrivacy(ADA))).toEqual({ showMemberSince: false, showPaymentsReceived: true });
    expect(await t.uow.run((r) => r.accounts.getPrivacy("0192f0a0-0000-7000-8000-0000000000ff"))).toBeNull();
  });
});

describe("recovery and freezing", () => {
  const sessions = () => t.owner<{ id: string; revoked_at: Date | null }[]>`select id, revoked_at from sessions order by id`;
  async function session(userId: string, revokedAt: Date | null = null): Promise<string> {
    const id = crypto.randomUUID();
    await t.owner`insert into sessions (id, user_id, token_sha256, user_agent, expires_at, revoked_at) values (${id}, ${userId}, ${id}, 'ua', ${new Date(NOW.getTime() + 86_400_000)}, ${revokedAt})`;
    return id;
  }
  const contacts = (userId: string) => t.owner<{ kind: string; value: string }[]>`select kind, value from contacts where user_id = ${userId} order by kind, value`;

  it("revokeAllSessions revokes every session", async () => {
    const earlier = new Date(NOW.getTime() - 1000);
    await session(ADA);
    await session(ADA);
    const old = await session(ADA, earlier);
    const bobs = await session(BOB);
    expect(await t.uow.run((r) => r.accounts.revokeAllSessions(ADA, NOW))).toBe(2);
    const rows = await sessions();
    for (const s of rows) {
      if (s.id === bobs) expect(s.revoked_at).toBeNull();
      else if (s.id === old) expect(s.revoked_at).toEqual(earlier);
      else expect(s.revoked_at).toEqual(NOW);
    }
  });

  it("extendMoneyOutLock never shortens a lock", async () => {
    const later = new Date("2026-11-20T00:00:00Z");
    const sooner = new Date("2026-11-19T00:00:00Z");
    await t.uow.run((r) => r.accounts.extendMoneyOutLock(ADA, sooner));
    expect((await t.uow.run((r) => r.accounts.getCashoutProfile(ADA)))?.moneyOutLockedUntil).toEqual(sooner);
    await t.uow.run((r) => r.accounts.extendMoneyOutLock(ADA, later));
    await t.uow.run((r) => r.accounts.extendMoneyOutLock(ADA, sooner));
    expect((await t.uow.run((r) => r.accounts.lockCashoutProfile(ADA)))?.moneyOutLockedUntil).toEqual(later);
    // The app role can never move the lock earlier or clear it; the owner can.
    await expect(t.db.$client`update users set money_out_locked_until = ${sooner.toISOString()} where id = ${ADA}`).rejects.toThrow(/only ops/);
    await expect(t.db.$client`update users set money_out_locked_until = null where id = ${ADA}`).rejects.toThrow(/only ops/);
    await t.owner`update users set money_out_locked_until = null where id = ${ADA}`;
  });

  it("freezes and unfreezes, sets the tier and the recovery checkup time", async () => {
    await t.uow.run(async (r) => {
      await r.accounts.setFrozen(ADA, NOW);
      await r.accounts.setTier(ADA, 2);
      await r.accounts.setRecoveryChecked(ADA, NOW);
    });
    expect(await t.uow.run((r) => r.accounts.getCashoutProfile(ADA))).toMatchObject({ tier: 2, frozenAt: NOW });
    expect(await t.owner`select recovery_checked_at from users where id = ${ADA}`).toEqual([{ recovery_checked_at: NOW }]);
    // Only the owner (the ops CLI) unfreezes.
    expect(await dbError(t.uow.run((r) => r.accounts.setFrozen(ADA, null)))).toMatch(/only ops/);
    const ownerDb = createDb(t.ownerUrl, { max: 1 });
    try {
      const silent = { info: () => {}, warn: () => {}, error: () => {}, child: () => silent };
      await createUnitOfWork(ownerDb, { cipher: testCipher(), log: silent }).run((r) => r.accounts.setFrozen(ADA, null));
    } finally {
      await ownerDb.$client.end();
    }
    expect((await t.uow.run((r) => r.accounts.getCashoutProfile(ADA)))?.frozenAt).toBeNull();
    expect((await t.uow.run((r) => r.accounts.getCashoutProfile(BOB)))?.tier).toBe(1);
  });

  it("replaceContact swaps only the contact of that kind, and refuses another user's contact", async () => {
    await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@old.example', ${ADA}), ('phone', '+2348011111111', ${ADA}), ('email', 'bob@example.com', ${BOB})`;
    expect(await t.uow.run((r) => r.accounts.replaceContact(ADA, "email", "ada@new.example"))).toBe(true);
    expect(await contacts(ADA)).toEqual([{ kind: "email", value: "ada@new.example" }, { kind: "phone", value: "+2348011111111" }]);
    // The same contact again is a no-op.
    expect(await t.uow.run((r) => r.accounts.replaceContact(ADA, "email", "ada@new.example"))).toBe(true);
    expect(await t.uow.run((r) => r.accounts.replaceContact(ADA, "email", "bob@example.com"))).toBe(false);
    expect(await contacts(ADA)).toEqual([{ kind: "email", value: "ada@new.example" }, { kind: "phone", value: "+2348011111111" }]);
    expect(await contacts(BOB)).toEqual([{ kind: "email", value: "bob@example.com" }]);
  });

  it("kindsHeldByOthers names the kinds of the given contacts another user holds now", async () => {
    await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@new.example', ${ADA}), ('phone', '+2348011111111', ${BOB})`;
    const list = [{ kind: "email" as const, value: "ada@new.example" }, { kind: "phone" as const, value: "+2348011111111" }, { kind: "email" as const, value: "nobody@example.com" }];
    expect(await t.uow.run((r) => r.accounts.kindsHeldByOthers(ADA, list))).toEqual(["phone"]);
    expect(await t.uow.run((r) => r.accounts.kindsHeldByOthers(BOB, list))).toEqual(["email"]);
  });

  it("restoreContacts puts back the snapshot and removes the rest, skipping (and naming the kind of) a contact another user now holds", async () => {
    await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@new.example', ${ADA}), ('phone', '+2348011111111', ${ADA})`;
    const phone = { kind: "phone" as const, value: "+2348011111111" };
    const snapshot = [{ kind: "email" as const, value: "ada@old.example" }, phone];
    expect(await t.uow.run((r) => r.accounts.restoreContacts(ADA, snapshot))).toEqual([]);
    expect(await contacts(ADA)).toEqual([{ kind: "email", value: "ada@old.example" }, { kind: "phone", value: "+2348011111111" }]);
    await t.owner`insert into contacts (kind, value, user_id) values ('email', 'taken@example.com', ${BOB})`;
    expect(await t.uow.run((r) => r.accounts.restoreContacts(ADA, [{ kind: "email", value: "taken@example.com" }, phone]))).toEqual(["email"]);
    expect(await contacts(ADA)).toEqual([{ kind: "phone", value: "+2348011111111" }]);
    expect(await contacts(BOB)).toEqual([{ kind: "email", value: "taken@example.com" }]);
  });
});

/** A promise and the function that settles it: holds a transaction open at a chosen point. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((res) => (open = res));
  return { wait, open };
}
/** Resolves once the given app-role backend is waiting on a lock, so the interleaving is real, not timed. */
async function waitForLockWait(): Promise<void> {
  for (let i = 0; i < 80; i++) {
    const [row] = await t.owner<{ n: number }[]>`select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`;
    if ((row?.n ?? 0) > 0) return;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new Error("no transaction ever waited on a lock");
}

describe("contact changes under concurrency", () => {
  const contacts = (userId: string) => t.owner<{ kind: string; value: string }[]>`select kind, value from contacts where user_id = ${userId} order by kind, value`;
  beforeEach(async () => {
    await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@old.example', ${ADA}), ('phone', '+2348011111111', ${ADA})`;
  });

  it("two replaceContact calls at once leave exactly one contact of that kind", async () => {
    const g = gate();
    const first = t.uow.run(async (r) => {
      expect(await r.accounts.replaceContact(ADA, "email", "one@example.com")).toBe(true);
      await g.wait;
    });
    await new Promise((res) => setTimeout(res, 50));
    const second = t.uow.run((r) => r.accounts.replaceContact(ADA, "email", "two@example.com"));
    try {
      await waitForLockWait();
    } finally {
      g.open();
    }
    await Promise.all([first, second]);
    expect(await contacts(ADA)).toEqual([{ kind: "email", value: "two@example.com" }, { kind: "phone", value: "+2348011111111" }]);
  });

  it("a restore racing a replace leaves only the snapshot", async () => {
    const g = gate();
    const replace = t.uow.run(async (r) => {
      await r.accounts.replaceContact(ADA, "email", "attacker@example.com");
      await g.wait;
    });
    await new Promise((res) => setTimeout(res, 50));
    const restore = t.uow.run((r) => r.accounts.restoreContacts(ADA, [{ kind: "email", value: "ada@old.example" }, { kind: "phone", value: "+2348011111111" }]));
    try {
      await waitForLockWait();
    } finally {
      g.open();
    }
    await Promise.all([replace, restore]);
    expect(await contacts(ADA)).toEqual([{ kind: "email", value: "ada@old.example" }, { kind: "phone", value: "+2348011111111" }]);
  });

  it("a sign-in in flight when not-me runs has its session revoked", async () => {
    await t.owner`update contacts set value = 'attacker@example.com' where kind = 'email'`;
    const g = gate();
    const sessionId = crypto.randomUUID();
    const signIn = t.uow.run(async (r) => {
      const userId = await r.identity.findUserIdByContact({ kind: "email", value: "attacker@example.com" });
      expect(userId).toBe(ADA);
      await r.identity.createSession({ userId: ADA, tokenSha256: sessionId, userAgent: "ua", now: NOW, expiresAt: new Date(NOW.getTime() + 86_400_000) });
      await g.wait;
    });
    await new Promise((res) => setTimeout(res, 50));
    const notMe = t.uow.run(async (r) => {
      await r.accounts.restoreContacts(ADA, [{ kind: "email", value: "ada@old.example" }]);
      return r.accounts.revokeAllSessions(ADA, NOW);
    });
    try {
      await waitForLockWait();
    } finally {
      g.open();
    }
    const [, revoked] = await Promise.all([signIn, notMe]);
    expect(revoked).toBe(1);
    expect(await t.owner`select revoked_at from sessions`).toEqual([{ revoked_at: NOW }]);
  });

  const stepUpRow = (userId: string) =>
    t.owner`insert into step_up_codes (id, user_id, purpose, subject_id, code_hmac, expires_at) values (${crypto.randomUUID()}, ${userId}, 'cash_out', 'req-1', 'h', ${new Date(NOW.getTime() + 600_000)})`;
  const pause = (ms: number) => new Promise((res) => setTimeout(res, ms));
  /** Resolves "pending" if the promise has not settled within `ms`. */
  const settledWithin = (p: Promise<unknown>, ms: number): Promise<"done" | "pending"> =>
    Promise.race([p.then(() => "done" as const), pause(ms).then(() => "pending" as const)]);

  it("a contact change still waits for a sign-in holding the user row FOR SHARE", async () => {
    const g = gate();
    const aHeld = gate();
    const a = t.uow.run(async (r) => {
      await r.identity.findUserIdByContact({ kind: "email", value: "ada@old.example" });
      aHeld.open();
      await g.wait;
    });
    let b: Promise<unknown> = Promise.resolve();
    try {
      await aHeld.wait;
      b = t.uow.run((r) => r.accounts.replaceContact(ADA, "email", "new@example.com"));
      expect(await settledWithin(b, 300)).toBe("pending");
    } finally {
      g.open();
      await Promise.allSettled([a, b]);
    }
    await b;
    expect(await contacts(ADA)).toContainEqual({ kind: "email", value: "new@example.com" });
  });

  it("a contact change does not block a foreign-key check on the user", async () => {
    const g = gate();
    const aHeld = gate();
    const a = t.uow.run(async (r) => {
      await r.accounts.replaceContact(ADA, "email", "new@example.com");
      aHeld.open();
      await g.wait;
    });
    let b: Promise<unknown> = Promise.resolve();
    try {
      await aHeld.wait;
      b = stepUpRow(ADA);
      expect(await settledWithin(b, 300)).toBe("done");
    } finally {
      g.open();
      await Promise.allSettled([a, b]);
    }
  });

  it("the recovery-completion lock order lets a foreign-key check through", async () => {
    const g = gate();
    const aHeld = gate();
    const a = t.uow.run(async (r) => {
      await r.accounts.lockCashoutProfile(ADA);
      await r.accounts.replaceContact(ADA, "email", "new@example.com");
      aHeld.open();
      await g.wait;
    });
    let b: Promise<unknown> = Promise.resolve();
    try {
      await aHeld.wait;
      b = stepUpRow(ADA);
      expect(await settledWithin(b, 300)).toBe("done");
    } finally {
      g.open();
      await Promise.allSettled([a, b]);
    }
  });

  it("a sign-in that starts while not-me holds the user finds the contact gone", async () => {
    const g = gate();
    const notMe = t.uow.run(async (r) => {
      await r.accounts.restoreContacts(ADA, [{ kind: "email", value: "ada@old.example" }]);
      await g.wait;
    });
    await new Promise((res) => setTimeout(res, 50));
    const signIn = t.uow.run((r) => r.identity.findUserIdByContact({ kind: "phone", value: "+2348011111111" }));
    try {
      await waitForLockWait();
    } finally {
      g.open();
    }
    const [, found] = await Promise.all([notMe, signIn]);
    expect(found).toBeNull();
  });
});
