import { usd } from "@settle/contracts";
import type { WalletProvider } from "@settle/ports";
import { describe, expect, it } from "vitest";

export function describeWalletProviderConformance(
  name: string,
  makeWallet: () => WalletProvider | Promise<WalletProvider>,
): void {
  describe(`WalletProvider conformance: ${name}`, () => {
    it("manifest declares at least one receive route", async () => {
      const w = await makeWallet();
      expect(w.manifest.provider).toMatch(/\S/);
      expect(w.manifest.receive.length).toBeGreaterThan(0);
    });

    it("createAccount returns lowercased addresses covering every declared receive chain and a hidden key", async () => {
      const w = await makeWallet();
      const r = await w.createAccount({ userId: `u-${Math.random()}`, label: "main" });
      expect(r.kind).toBe("ok");
      if (r.kind !== "ok") return;
      expect(r.value.providerAccountId).toMatch(/\S/);
      expect(r.value.addresses.length).toBeGreaterThan(0);
      const have = new Set(r.value.addresses.map((a) => a.chain));
      for (const x of w.manifest.receive) expect(have.has(x.chain)).toBe(true);
      for (const a of r.value.addresses) {
        if (a.chain !== "solana") expect(a.address).toBe(a.address.toLowerCase());
      }
      if (r.value.key) {
        expect(JSON.stringify(r.value)).not.toContain(r.value.key.reveal());
        expect(String(r.value.key)).toBe("[secret]");
      }
    });

    it("a retry-safe createAccount repeated for the same user and label returns the same account and key", async () => {
      const w = await makeWallet();
      if (!w.manifest.createAccountRetrySafe) return;
      const input = { userId: `u-${Math.random()}`, label: `settle-${Math.random()}` };
      const a = await w.createAccount(input);
      const b = await w.createAccount(input);
      if (a.kind !== "ok" || b.kind !== "ok") throw new Error("expected ok");
      expect(b.value.providerAccountId).toBe(a.value.providerAccountId);
      expect(b.value.addresses).toEqual(a.value.addresses);
      expect(b.value.key?.reveal()).toBe(a.value.key?.reveal());
    });

    it("balances returns ok for a created account", async () => {
      const w = await makeWallet();
      const c = await w.createAccount({ userId: `u-${Math.random()}`, label: "main" });
      if (c.kind !== "ok") throw new Error("expected ok");
      expect((await w.balances(c.value.providerAccountId)).kind).toBe("ok");
    });

    it("transfer is ok with a provider ref or tx hash, rejected, or unknown", async () => {
      const w = await makeWallet();
      const c = await w.createAccount({ userId: `u-${Math.random()}`, label: "main" });
      if (c.kind !== "ok") throw new Error("expected ok");
      const r = await w.transfer({
        providerAccountId: c.value.providerAccountId,
        to: `0x${"cd".repeat(20)}`,
        asset: "base:usdc",
        amount: usd(1_000_000n),
      });
      expect(["ok", "unknown", "rejected"]).toContain(r.kind);
      if (r.kind === "ok") expect(r.value.providerRef ?? r.value.txHash).toMatch(/\S/);
    });

    it("transfer to a malformed recipient is rejected and never throws", async () => {
      const w = await makeWallet();
      const c = await w.createAccount({ userId: `u-${Math.random()}`, label: "main" });
      if (c.kind !== "ok") throw new Error("expected ok");
      const r = await w.transfer({
        providerAccountId: c.value.providerAccountId,
        to: "not-an-address",
        asset: "base:usdc",
        amount: usd(1_000_000n),
      });
      expect(r.kind).toBe("rejected");
    });

    it("estimateFee answers ok with a positive Usd, or unknown; never throws", async () => {
      const w = await makeWallet();
      const c = await w.createAccount({ userId: `u-${Math.random()}`, label: "main" });
      if (c.kind !== "ok") throw new Error("expected ok");
      const r = await w.estimateFee({
        providerAccountId: c.value.providerAccountId,
        to: `0x${"cd".repeat(20)}`,
        asset: "base:usdc",
        amount: usd(5_000_000n),
      });
      expect(["ok", "unknown"]).toContain(r.kind);
      if (r.kind === "ok") expect(r.value > 0n).toBe(true);
    });

    it("the manifest never claims transfers are retry-safe", async () => {
      expect((await makeWallet()).manifest.transferRetrySafe).toBe(false);
    });
  });
}
