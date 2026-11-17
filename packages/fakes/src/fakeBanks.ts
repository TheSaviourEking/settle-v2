import { ok, rejected, unknown } from "@settle/contracts";
import type { BankDirectory } from "@settle/ports";

const BANKS: Array<{ code: string; name: string }> = [
  { code: "058", name: "GTBank" },
  { code: "044", name: "Access Bank" },
];

export function createFakeBanks(): BankDirectory {
  return {
    async banks() {
      return ok(BANKS.map((b) => ({ ...b })));
    },
    async resolveAccount({ bankCode, accountNumber }) {
      if (accountNumber === "0000000000") return unknown("fake bank directory timed out");
      if (accountNumber === "0123456789" && BANKS.some((b) => b.code === bankCode)) {
        return ok({ accountName: "ADA OKONKWO" });
      }
      return rejected("BANK_ACCOUNT_UNRESOLVED", "Account could not be resolved");
    },
  };
}
