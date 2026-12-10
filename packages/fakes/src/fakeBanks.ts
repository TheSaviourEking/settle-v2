import { ok, rejected, unknown } from "@settle/contracts";
import type { BankDirectory } from "@settle/ports";

const BANKS: Array<{ code: string; name: string }> = [
  { code: "058", name: "GTBank" },
  { code: "044", name: "Access Bank" },
];

/**
 * Also held by ADA OKONKWO: every number from 0800000000 to 0899999999. Account recovery finds an account by its
 * bank account only when one account holds it, so an e2e test that recovers signs up with a number of its own.
 */
const E2E_OWN_ACCOUNT = /^08\d{8}$/;

export function createFakeBanks(): BankDirectory {
  return {
    async banks() {
      return ok(BANKS.map((b) => ({ ...b })));
    },
    async resolveAccount({ bankCode, accountNumber }) {
      if (accountNumber === "0000000000") return unknown("fake bank directory timed out");
      if ((accountNumber === "0123456789" || E2E_OWN_ACCOUNT.test(accountNumber)) && BANKS.some((b) => b.code === bankCode)) {
        return ok({ accountName: "ADA OKONKWO" });
      }
      return rejected("BANK_ACCOUNT_UNRESOLVED", "Account could not be resolved");
    },
  };
}
