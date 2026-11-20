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
  payable: [{ chain: "base", asset: "USDC" }],
  ...over,
});
const watchRows = async (): Promise<Array<{ key: string; payload: unknown }>> =>
  t.owner<{ key: string; payload: unknown }[]>`select key, payload from outbox where topic = 'address.watch' order by key`;
const rejectingVault: KeyVault = { escrow: async () => rejected("VAULT_DOWN", "no") };
/** Accepts any key and records what provisionWallet asked it to check. */
const recordingVault = (seen: Array<{ ref: string; evmAddress: string }> = []): KeyVault & { seen: typeof seen } => ({
  seen,
  escrow: async (ref, _key, expect) => (seen.push({ ref, evmAddress: expect.evmAddress }), ok(undefined)),
});

describe("provisionWallet", () => {
  it("escrows the key, stores the account and holder accounts, and marks the wallet ready", async () => {
    await addUser();
    const vault = createFakeVault();
    expect(await provisionWallet(deps({ vault }), USER)).toBe("ready");
    expect(await status()).toBe("ready");
    const [w] = await t.owner<{ provider: string; provider_account_id: string }[]>`select * from wallet_accounts`;
    expect(w?.provider).toBe("fake");
    const [a] = await t.owner<{ address: string }[]>`select address from wallet_addresses where chain = 'base'`;
    expect(await vault.escrowed(`wallet:${w?.provider_account_id}:${a?.address}`)).toMatch(/^[0-9a-f]{64}$/);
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
      manifest: { provider: "fake", receive: [{ chain: "base", assets: ["USDC"] }], createAccountRetrySafe: true, transferRetrySafe: false },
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
      transfer: async () => unknown("not used"),
      estimateFee: async () => unknown("not used"),
    };
    const vault = recordingVault();
    expect(await provisionWallet(deps({ wallet, vault }), USER)).toBe("ready");
    expect(vault.seen).toEqual([
      {
        ref: "wallet:acct-1:0xabcdef0123456789abcdef0123456789abcdef01",
        evmAddress: "0xabcdef0123456789abcdef0123456789abcdef01",
      },
    ]);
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
    // One provider (retry-safe createAccount returns the same account to every racer).
    const wallet = createFakeWallet();
    const rs = await Promise.all([1, 2, 3, 4].map(() => provisionWallet(deps({ wallet }), USER)));
    expect(rs.every((r) => r === "ready")).toBe(true);
    expect(await count("wallet_accounts")).toBe(1);
    expect(await count("wallet_addresses")).toBe(1);
  });

  it("labels the provider account settle-{userId}", async () => {
    await addUser();
    const base = createFakeWallet();
    const seen: Array<{ userId: string; label: string }> = [];
    const wallet: WalletProvider = { ...base, createAccount: (i) => (seen.push(i), base.createAccount(i)) };
    expect(await provisionWallet(deps({ wallet }), USER)).toBe("ready");
    expect(seen).toEqual([{ userId: USER, label: `settle-${USER}` }]);
  });

  it("concurrent provisions against providers that disagree on the key store only an escrowed address", async () => {
    await addUser();
    // Separate FakeWallet instances: each returns the same provider account id (fake-acct-1) with its own key.
    const vault = createFakeVault();
    const issued = new Map<string, string>(); // base address -> key
    const racer = (): WalletProvider => {
      const w = createFakeWallet();
      return {
        ...w,
        createAccount: async (i) => {
          const r = await w.createAccount(i);
          const address = r.kind === "ok" ? r.value.addresses[0]?.address : undefined;
          if (r.kind === "ok" && r.value.key && address) issued.set(address, r.value.key.reveal());
          return r;
        },
      };
    };
    // Every racer escrows before any stores, then they store in reverse order: the last to escrow
    // stores first, which is the interleaving that would pair a stored address with another's key.
    // Deterministic: each racer holds after its escrow until released, and the next racer is released
    // only once the previous one has settled. No sleeps, no polling.
    const N = 4;
    const arrivals: number[] = []; // racer indices, in the order they finished escrowing
    const release: Array<() => void> = [];
    let allIn: () => void = () => {};
    const everyoneEscrowed = new Promise<void>((res) => (allIn = res));
    const gatedFor = (i: number): KeyVault => ({
      escrow: async (ref, key, expect) => {
        const r = await vault.escrow(ref, key, expect);
        const held = new Promise<void>((res) => (release[i] = res));
        arrivals.push(i);
        if (arrivals.length === N) allIn();
        await held;
        return r;
      },
    });
    const runs = Array.from({ length: N }, (_, i) =>
      provisionWallet(deps({ wallet: racer(), vault: gatedFor(i) }), USER).then(
        (r) => r,
        (e: Error) => `threw: ${e.message}`,
      ),
    );
    await everyoneEscrowed;
    for (const i of [...arrivals].reverse()) {
      release[i]?.();
      await runs[i]; // settled (stored, retry or needs_review) before the next racer may store
    }
    const rs = await Promise.all(runs);

    expect(await count("wallet_accounts")).toBe(1);
    const rows = await t.owner<{ chain: string; address: string; provider_account_id: string }[]>`
      select chain, address, provider_account_id from wallet_addresses`;
    expect(rows).toHaveLength(1);
    const stored = rows[0];
    if (!stored) throw new Error("expected a stored address");
    // The stored address's own key is what the vault holds for it.
    expect(await vault.escrowed(`wallet:${stored.provider_account_id}:${stored.address}`)).toBe(issued.get(stored.address));
    expect(rs.filter((r) => r === "ready")).toHaveLength(1);
    for (const r of rs) expect(["ready", "retry", "needs_review"]).toContain(r);
    expect(await status()).toBe("ready");
    // A loser re-run finds the stored wallet.
    expect(await provisionWallet(deps({ wallet: racer(), vault }), USER)).toBe("ready");
  });

  it("concurrent provisions with disagreeing providers, ungated, are equally safe", async () => {
    await addUser();
    const vault = createFakeVault();
    const rs = await Promise.all(
      [1, 2, 3, 4, 5, 6].map(() => provisionWallet(deps({ wallet: createFakeWallet(), vault }), USER)),
    );
    for (const r of rs) expect(["ready", "retry", "needs_review"]).toContain(r);
    const rows = await t.owner<{ address: string; provider_account_id: string }[]>`select address, provider_account_id from wallet_addresses`;
    expect(rows).toHaveLength(1);
    const [row] = rows;
    const key = await vault.escrowed(`wallet:${row?.provider_account_id}:${row?.address}`);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });

  it("an EVM address that differs from the base address is needs_review, never escrowed or stored", async () => {
    await addUser();
    const vault = recordingVault();
    const wallet: WalletProvider = {
      manifest: { provider: "fake", receive: [{ chain: "base", assets: ["USDC"] }], createAccountRetrySafe: true, transferRetrySafe: false },
      createAccount: async () =>
        ok({
          providerAccountId: "acct-m",
          addresses: [
            { chain: "base", address: "0xabcdef0123456789abcdef0123456789abcdef01" },
            { chain: "ethereum", address: "0xABCDEF0123456789ABCDEF0123456789ABCDEF01" }, // same, other case: fine
            { chain: "bsc", address: "0x1111111111111111111111111111111111111111" },
            { chain: "solana", address: "SoLaNaAddr1111" },
          ],
          key: secretHandoff("k"),
        }),
      balances: async () => ok([]),
      transfer: async () => unknown("not used"),
      estimateFee: async () => unknown("not used"),
    };
    expect(await provisionWallet(deps({ wallet, vault }), USER)).toBe("needs_review");
    expect(vault.seen).toEqual([]);
    expect(await status()).toBe("needs_review");
    expect(await count("wallet_accounts")).toBe(0);
    expect(await count("wallet_addresses")).toBe(0);
    expect(await count("ledger_accounts")).toBe(0);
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

  it("a late needs_review write never overwrites ready", async () => {
    await addUser();
    expect(await provisionWallet(deps(), USER)).toBe("ready");
    await t.uow.run((r) => r.accounts.setWalletStatus(USER, "needs_review"));
    expect(await status()).toBe("ready");
  });

  it("a user with a wallet row never calls createAccount again", async () => {
    await addUser();
    const base = createFakeWallet();
    let calls = 0;
    const wallet: WalletProvider = { ...base, createAccount: (i) => (calls++, base.createAccount(i)) };
    expect(await provisionWallet(deps({ wallet }), USER)).toBe("ready");
    expect(calls).toBe(1);
    // Status flipped behind our back (e.g. by an older writer): the wallet row still wins.
    await t.owner`update users set wallet_status = 'needs_review' where id = ${USER}`;
    expect(await provisionWallet(deps({ wallet }), USER)).toBe("ready");
    expect(calls).toBe(1);
    expect(await count("wallet_accounts")).toBe(1);
  });

  it("unknown with a non-retry-safe provider is needs_review", async () => {
    await addUser();
    const base = createFakeWallet();
    const wallet: WalletProvider = {
      ...base,
      manifest: { ...base.manifest, createAccountRetrySafe: false },
      createAccount: async () => unknown("timeout"),
    };
    expect(await provisionWallet(deps({ wallet }), USER)).toBe("needs_review");
    expect(await status()).toBe("needs_review");
  });

  it("an address owned by another user fails loudly and stores nothing for the new user", async () => {
    await addUser();
    const B = "0192f0a0-0000-7000-8000-000000000002";
    await t.owner`insert into users (id, username, display_name) values (${B}, 'bob', 'Bob')`;
    await t.owner`insert into wallet_addresses (chain, address, user_id, provider_account_id)
      values ('base', '0xabc0000000000000000000000000000000000001', ${USER}, 'acct-a')`;
    const wallet: WalletProvider = {
      manifest: { provider: "fake", receive: [{ chain: "base", assets: ["USDC"] }], createAccountRetrySafe: true, transferRetrySafe: false },
      createAccount: async () =>
        ok({
          providerAccountId: "acct-b",
          addresses: [{ chain: "base", address: "0xABC0000000000000000000000000000000000001" }],
          key: secretHandoff("k"),
        }),
      balances: async () => ok([]),
      transfer: async () => unknown("not used"),
      estimateFee: async () => unknown("not used"),
    };
    await expect(provisionWallet({ ...deps({ wallet, vault: recordingVault() }) }, B)).rejects.toThrow(/address/i);
    const rows = await t.owner`select 1 from wallet_accounts where user_id = ${B}`;
    expect(rows).toHaveLength(0);
    const [b] = await t.owner<{ wallet_status: string }[]>`select wallet_status from users where id = ${B}`;
    expect(b?.wallet_status).not.toBe("ready");
    expect(await count("ledger_accounts")).toBe(0);
  });

  it("a vault that answers unknown (a transient database error) is retry, not needs_review, and a retry adopts the same wallet", async () => {
    await addUser();
    const wallet = createFakeWallet();
    const flaky: KeyVault = { escrow: async () => unknown("escrow insert failed (57P01)") };
    expect(await provisionWallet(deps({ wallet, vault: flaky }), USER)).toBe("retry");
    expect(await status()).toBe("pending");
    expect(await count("wallet_accounts")).toBe(0);
    // The retry finds the provider account by name (the fake adopts by label) and the vault now answers.
    const vault = createFakeVault();
    expect(await provisionWallet(deps({ wallet, vault }), USER)).toBe("ready");
    expect(await count("wallet_accounts")).toBe(1);
  });

  it("a vault unknown with a non-retry-safe provider is needs_review (a retry could create a second account)", async () => {
    await addUser();
    const base = createFakeWallet();
    const wallet: WalletProvider = { ...base, manifest: { ...base.manifest, createAccountRetrySafe: false } };
    expect(await provisionWallet(deps({ wallet, vault: { escrow: async () => unknown("t") } }), USER)).toBe("needs_review");
  });

  it("a vault key mismatch is needs_review and stores nothing", async () => {
    await addUser();
    const base = createFakeWallet();
    const vault = createFakeVault();
    // The provider hands back someone else's address with this account's key.
    const wallet: WalletProvider = {
      ...base,
      createAccount: async (i) => {
        const real = await base.createAccount(i);
        const other = await base.createAccount({ userId: "someone-else", label: "x" });
        if (real.kind !== "ok" || other.kind !== "ok") throw new Error("expected ok");
        return ok({ ...real.value, addresses: other.value.addresses });
      },
    };
    expect(await provisionWallet(deps({ wallet, vault }), USER)).toBe("needs_review");
    expect(await status()).toBe("needs_review");
    expect(await count("wallet_accounts")).toBe(0);
    expect(await count("wallet_addresses")).toBe(0);
    expect(await count("ledger_accounts")).toBe(0);
    expect(await vault.escrowed("wallet:fake-acct-1")).toBeUndefined();
  });

  it("a wallet without a base address is needs_review and never reaches the vault", async () => {
    await addUser();
    const vault = recordingVault();
    const wallet: WalletProvider = {
      manifest: { provider: "fake", receive: [{ chain: "solana", assets: ["USDC"] }], createAccountRetrySafe: true, transferRetrySafe: false },
      createAccount: async () =>
        ok({ providerAccountId: "acct-s", addresses: [{ chain: "solana", address: "SoLaNaAddr1111" }], key: secretHandoff("k") }),
      balances: async () => ok([]),
      transfer: async () => unknown("not used"),
      estimateFee: async () => unknown("not used"),
    };
    expect(await provisionWallet(deps({ wallet, vault }), USER)).toBe("needs_review");
    expect(vault.seen).toEqual([]);
    expect(await count("wallet_accounts")).toBe(0);
  });

  it("provision enqueues one address.watch per payable chain, in the ready transaction", async () => {
    await addUser();
    const wallet: WalletProvider = {
      manifest: { provider: "fake", receive: [{ chain: "base", assets: ["USDC"] }], createAccountRetrySafe: true, transferRetrySafe: false },
      createAccount: async () =>
        ok({
          providerAccountId: "acct-w",
          addresses: [
            { chain: "base", address: "0xAbCdEf0123456789aBcDeF0123456789ABCDEF01" },
            { chain: "solana", address: "SoLaNaAddr1111" },
          ],
          key: secretHandoff("k"),
        }),
      balances: async () => ok([]),
      transfer: async () => unknown("not used"),
      estimateFee: async () => unknown("not used"),
    };
    // base is payable twice (USDC, USDT): still one watch. solana is not payable: none.
    const payable = [{ chain: "base", asset: "USDC" }, { chain: "base", asset: "USDT" }] as const;
    expect(await provisionWallet(deps({ wallet, vault: recordingVault(), payable }), USER)).toBe("ready");
    const address = "0xabcdef0123456789abcdef0123456789abcdef01";
    expect(await watchRows()).toEqual([{ key: `watch:base:${address}`, payload: { chain: "base", address } }]);
    // Re-running enqueues nothing new.
    expect(await provisionWallet(deps({ wallet, vault: recordingVault(), payable }), USER)).toBe("ready");
    expect(await watchRows()).toHaveLength(1);
  });

  it("a failed or needs_review provision enqueues no address.watch", async () => {
    await addUser();
    expect(await provisionWallet(deps({ vault: rejectingVault }), USER)).toBe("needs_review");
    expect(await watchRows()).toEqual([]);
  });
});
