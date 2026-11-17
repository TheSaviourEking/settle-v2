import type { BankDirectory } from "@settle/ports";
import { describe, expect, it } from "vitest";

type Account = { bankCode: string; accountNumber: string };

export interface BankDirectoryControls {
  /** An account the directory resolves; `accountName` is asserted when given. */
  knownAccount(): (Account & { accountName?: string }) | Promise<Account & { accountName?: string }>;
  /** An account whose lookup yields a definite "cannot resolve" answer (rejected). */
  unresolvableAccount(): Account | Promise<Account>;
  /** An account whose lookup yields no definite answer (unknown, e.g. timeout). */
  unknownAccount(): Account | Promise<Account>;
}

export function describeBankDirectoryConformance(
  name: string,
  makeDirectory: () => BankDirectory | Promise<BankDirectory>,
  controls: BankDirectoryControls,
): void {
  describe(`BankDirectory conformance: ${name}`, () => {
    it("banks lists code and name", async () => {
      const r = await (await makeDirectory()).banks();
      expect(r.kind).toBe("ok");
      if (r.kind !== "ok") return;
      expect(r.value.length).toBeGreaterThan(0);
      for (const b of r.value) {
        expect(b.code).toMatch(/\S/);
        expect(b.name).toMatch(/\S/);
      }
    });

    it("resolves a known account to a non-empty name", async () => {
      const { accountName, ...acct } = await controls.knownAccount();
      const r = await (await makeDirectory()).resolveAccount(acct);
      expect(r.kind).toBe("ok");
      if (r.kind !== "ok") return;
      expect(r.value.accountName).toMatch(/\S/);
      if (accountName !== undefined) expect(r.value.accountName).toBe(accountName);
    });

    it("rejects an unresolvable account", async () => {
      const r = await (await makeDirectory()).resolveAccount(await controls.unresolvableAccount());
      expect(r.kind).toBe("rejected");
      if (r.kind === "rejected") expect(r.code).toMatch(/\S/);
    });

    it("returns unknown when the lookup is inconclusive", async () => {
      const r = await (await makeDirectory()).resolveAccount(await controls.unknownAccount());
      expect(r.kind).toBe("unknown");
    });
  });
}
