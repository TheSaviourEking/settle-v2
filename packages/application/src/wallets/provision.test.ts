import { ok, rejected, unknown, type Outcome } from "@settle/contracts";
import { createFakeVault, createFakeWallet, FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { secretHandoff, type KeyVault, type WalletProvider } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { provisionWallet, type ProvisionDeps } from "./provision.js";

const t = useTestDb();
const USER = "0192f0a0-0000-7000-8000-000000000001";

async function addUser(): Promise<void> {
  await t.owner`insert into users (id, username, display_name) values (${USER}, 'ada', 'Ada')`;
}
const status = async (): Promise<string> => {
  const [r] = await t.owner<{ wallet_status: string }[]>`select wallet_status from users where id = ${USER}`;
  return r?.wallet_status ?? "";
};
const count = async (table: string): Promise<number> => {
  const [row] = await t.owner.unsafe<{ n: number }[]>(`select count(*)::int as n from ${table}`);
  return row?.n ?? -1;
};
const deps = (over: Partial<ProvisionDeps> = {}): ProvisionDeps => ({
  uow: t.uow,
  clock: new FixedClock(new Date("2026-11-16T10:00:00Z")),
  wallet: createFakeWallet(),
  vault: createFakeVault(),
  ...over,
});
const rejectingVault: KeyVault = { escrow: async () => rejected("VAULT_DOWN", "no") };

describe("provisionWallet", () => {
  it("escrows the key, stores the account and holder accounts, and marks the wallet ready", async () => {
    await addUser();
    const vault = createFakeVault();
    expect(await provisionWallet(deps({ vault }), USER)).toBe("ready");
    expect(await status()).toBe("ready");
    const [w] = await t.owner<{ provider: string; provider_account_id: string }[]>`select * from wallet_accounts`;
    expect(w?.provider).toBe("fake");
    expect(await vault.escrowed(`wallet:${w?.provider_account_id}`)).toMatch(/^fake-key-/);
    const keys = await t.owner<{ key: string; kind: string }[]>`select key, kind from ledger_accounts order by key`;
    expect(keys).toEqual([
      { key: `holder:fake:${w?.provider_account_id}:USDC`, kind: "holder" },
      { key: `holder:fake:${w?.provider_account_id}:USDT`, kind: "holder" },
    ]);
  });

  it("provision escrows the key before storing the account", async () => {
    await addUser();
    expect(await provisionWallet(deps({ vault: rejectingVault }), USER)).toBe("needs_review");
    expect(await status()).toBe("needs_review");
    expect(await count("wallet_accounts")).toBe(0);
    expect(await count("wallet_addresses")).toBe(0);
    expect(await count("ledger_accounts")).toBe(0);
    const throwing: KeyVault = { escrow: async () => Promise.reject(new Error("boom")) };
    expect(await provisionWallet(deps({ vault: throwing }), USER)).toBe("needs_review");
    expect(await count("wallet_accounts")).toBe(0);
  });

  it("stores EVM addresses lowercased", async () => {
    await addUser();
    const wallet: WalletProvider = {
      manifest: { provider: "fake", receive: [{ chain: "base", assets: ["USDC"] }], createAccountRetrySafe: true },
      createAccount: async () =>
        ok({
          providerAccountId: "acct-1",
          addresses: [
            { chain: "base", address: "0xAbCdEf0123456789aBcDeF0123456789ABCDEF01" },
            { chain: "solana", address: "SoLaNaAddr1111" },
          ],
          key: secretHandoff("k"),
        }),
      balances: async () => ok([]),
    };
    expect(await provisionWallet(deps({ wallet }), USER)).toBe("ready");
    const rows = await t.owner<{ chain: string; address: string; user_id: string; provider_account_id: string }[]>`
      select * from wallet_addresses order by chain`;
    expect(rows.map((r) => [r.chain, r.address, r.user_id, r.provider_account_id])).toEqual([
      ["base", "0xabcdef0123456789abcdef0123456789abcdef01", USER, "acct-1"],
      ["solana", "SoLaNaAddr1111", USER, "acct-1"],
    ]);
  });

  it("provision is idempotent per user", async () => {
    await addUser();
    const d = deps();
    expect(await provisionWallet(d, USER)).toBe("ready");
    expect(await provisionWallet(d, USER)).toBe("ready");
    expect(await count("wallet_accounts")).toBe(1);
    expect(await count("wallet_addresses")).toBe(1);
    const rs = await Promise.all([1, 2, 3, 4].map(() => provisionWallet(deps(), USER)));
    expect(rs.every((r) => r === "ready")).toBe(true);
    expect(await count("wallet_accounts")).toBe(1);
  });

  it("concurrent first provisions yield one wallet", async () => {
    await addUser();
    const rs = await Promise.all([1, 2, 3, 4].map(() => provisionWallet(deps(), USER)));
    expect(rs.every((r) => r === "ready")).toBe(true);
    expect(await count("wallet_accounts")).toBe(1);
    expect(await count("wallet_addresses")).toBe(1);
  });

  it("an unknown provider outcome is retry; rejected or a missing key is needs_review", async () => {
    await addUser();
    const base = createFakeWallet();
    const make = (r: Outcome<never> | "nokey"): WalletProvider => ({
      ...base,
      createAccount: async (i) => {
        if (r !== "nokey") return r;
        const real = await base.createAccount(i);
        return real.kind === "ok" ? ok({ ...real.value, key: null }) : real;
      },
    });
    expect(await provisionWallet(deps({ wallet: make(unknown("timeout")) }), USER)).toBe("retry");
    expect(await status()).toBe("pending");
    expect(await provisionWallet(deps({ wallet: make("nokey") }), USER)).toBe("needs_review");
    expect(await status()).toBe("needs_review");
    expect(await count("wallet_accounts")).toBe(0);
    await t.owner`update users set wallet_status = 'pending'`;
    expect(await provisionWallet(deps({ wallet: make(rejected("NOPE", "no")) }), USER)).toBe("needs_review");
    expect(await count("wallet_accounts")).toBe(0);
  });
});
