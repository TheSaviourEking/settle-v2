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

    it("createAccount returns lowercased addresses on declared chains and a hidden key", async () => {
      const w = await makeWallet();
      const r = await w.createAccount({ userId: `u-${Math.random()}`, label: "main" });
      expect(r.kind).toBe("ok");
      if (r.kind !== "ok") return;
      expect(r.value.providerAccountId).toMatch(/\S/);
      expect(r.value.addresses.length).toBeGreaterThan(0);
      const declared = new Set(w.manifest.receive.map((x) => x.chain));
      for (const a of r.value.addresses) {
        expect(declared.has(a.chain)).toBe(true);
        if (a.chain !== "solana") expect(a.address).toBe(a.address.toLowerCase());
      }
      if (r.value.key) {
        expect(JSON.stringify(r.value)).not.toContain(r.value.key.reveal());
        expect(String(r.value.key)).toBe("[secret]");
      }
    });

    it("balances returns ok for a created account", async () => {
      const w = await makeWallet();
      const c = await w.createAccount({ userId: `u-${Math.random()}`, label: "main" });
      if (c.kind !== "ok") throw new Error("expected ok");
      expect((await w.balances(c.value.providerAccountId)).kind).toBe("ok");
    });
  });
}
