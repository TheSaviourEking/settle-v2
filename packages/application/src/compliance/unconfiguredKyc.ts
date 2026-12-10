import { unknown } from "@settle/contracts";
import type { KycProvider } from "@settle/ports";

const NONE = "no kyc provider configured";

/** The launch KYC provider: none is chosen, so every check is `unknown` and no tier is raised. */
export function createUnconfiguredKyc(): KycProvider {
  return {
    manifest: { provider: "unconfigured", idKinds: [], confirmKinds: [], documents: false, documentNames: false },
    async lookupId() {
      return unknown(NONE);
    },
    async confirmId() {
      return unknown(NONE);
    },
    async submitDocument() {
      return unknown(NONE);
    },
    async documentResult() {
      return unknown(NONE);
    },
  };
}
