import { beforeEach, describe, expect, it } from "vitest";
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
    expect(await t.uow.run((r) => r.accounts.getCashoutProfile(ADA))).toEqual({ tier: 1, walletStatus: "pending", moneyOutLockedUntil: null });
    await t.owner`update users set tier = 2, wallet_status = 'ready', money_out_locked_until = ${new Date("2026-11-20T00:00:00Z")} where id = ${ADA}`;
    expect(await t.uow.run((r) => r.accounts.getCashoutProfile(ADA))).toEqual({
      tier: 2,
      walletStatus: "ready",
      moneyOutLockedUntil: new Date("2026-11-20T00:00:00Z"),
    });
    expect(await t.uow.run((r) => r.accounts.getCashoutProfile("0192f0a0-0000-7000-8000-0000000000ff"))).toBeNull();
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
      verifiedBank: true,
      showMemberSince: true,
      showPaymentsReceived: true,
      paymentsReceived: 0,
    });
    expect(JSON.stringify(p)).not.toMatch(/058|bank_name|bankName/);
    expect((await t.uow.run((r) => r.accounts.getPublicProfile("bob")))?.verifiedBank).toBe(false);
    expect(await t.uow.run((r) => r.accounts.getPublicProfile("nobody"))).toBeNull();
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
