import type { Outcome } from "@settle/contracts";
import { ok } from "@settle/contracts";
import type { BankDirectory } from "@settle/ports";
import { z } from "zod";
import type { Http } from "./http.js";

const institutions = z.array(z.object({ code: z.string().min(1), name: z.string().min(1) }));
const lookup = z.object({ account_name: z.string().min(1) });

export function createBanks(http: Http): BankDirectory {
  return {
    async banks(): Promise<Outcome<Array<{ code: string; name: string }>>> {
      const r = await http.request({
        method: "GET",
        path: "/institution",
        query: { country: "NG", channel: "BANK" },
        schema: institutions,
      });
      return r.kind === "ok" ? ok(r.value.map((b) => ({ code: b.code, name: b.name }))) : r;
    },
    async resolveAccount({ bankCode, accountNumber }) {
      const r = await http.request({
        method: "POST",
        path: "/institution/lookup",
        body: { country: "NG", beneficiary: { account_number: accountNumber, bank_code: bankCode } },
        schema: lookup,
        rejectCode: "BANK_ACCOUNT_UNRESOLVED",
      });
      return r.kind === "ok" ? ok({ accountName: r.value.account_name }) : r;
    },
  };
}
