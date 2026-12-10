import type { KycProvider, ScreeningProvider } from "@settle/ports";
import { createHttp, type HttpConfig } from "./http.js";
import { createDojahKyc } from "./kyc.js";
import { createDojahScreening } from "./screening.js";

export type DojahConfig = HttpConfig;

/**
 * The identity provider: `KycProvider` and person screening, on one account (`KYC_API_KEY`, `KYC_APP_ID`). Address
 * screening is not here: it stays our own sanctions list.
 */
export function createDojah(c: DojahConfig): { kyc: KycProvider; screening: Pick<ScreeningProvider, "screenPerson"> } {
  const http = createHttp(c);
  return { kyc: createDojahKyc(http), screening: createDojahScreening(http) };
}

export { BASE_URL, DEADLINE_MS } from "./http.js";
export { normaliseDob } from "./dates.js";
export { FACE_MIN_CONFIDENCE, FACE_REJECT_BELOW } from "./kyc.js";
export { MATCH_THRESHOLD } from "./screening.js";
