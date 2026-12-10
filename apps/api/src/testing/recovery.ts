import { expect } from "vitest";
import type { Api } from "./harness.js";
import { freshIp } from "./harness.js";

export const RECOVERY_COOKIE = "settle_recovery";
/** Ada's NIN as the fake provider knows it, under the name on her bank account ("ADA OKONKWO"). */
export const ADA_NIN = "12345678902";
export const ADA_BVN = "22345678901";
export const ADA_NAME = { first: "Ada", middle: null, last: "Okonkwo" };
export const NEW_EMAIL = "ada.recovered@example.com";

/** Every `Set-Cookie` line of a response, one per cookie. */
export const setCookies = (res: Response): string[] => res.headers.getSetCookie();
/** The `settle_recovery` Set-Cookie line, if the response set or cleared it. */
export const recoveryCookieLine = (res: Response): string | undefined => setCookies(res).find((l) => l.startsWith(`${RECOVERY_COOKIE}=`));
export const recoveryTokenOf = (res: Response): string | undefined => /^settle_recovery=([^;]*)/.exec(recoveryCookieLine(res) ?? "")?.[1];

/** Starts an attempt and answers its cookie value. */
export async function startRecovery(api: Api, ip = freshIp()): Promise<{ token: string; res: Response }> {
  const res = await api.call("POST", "/v1/recovery/start", { ip });
  expect(res.status).toBe(200);
  const token = recoveryTokenOf(res);
  if (!token) throw new Error("no recovery cookie");
  return { token, res };
}

/** One recovery step with the attempt's cookie (and only that cookie). */
export const recoveryStep = (api: Api, token: string, path: string, json: unknown, ip = freshIp()): Promise<Response> =>
  api.call("POST", `/v1/recovery/${path}`, { json, headers: { cookie: `${RECOVERY_COOKIE}=${token}` }, ip });

/** The fake provider knows Ada's NIN under her bank account's name, so a NIN try with no ID on file passes by name. */
export async function knowAdaNin(api: Api): Promise<void> {
  await api.composed.services.fakes?.kyc.setIdentity("nin", ADA_NIN, ADA_NAME);
}

export type RecoveryResponses = { started: Response; bank: Response; identity: Response; contact: Response; verify: Response };

/**
 * Ada (signed up with the only verified 058/0123456789 account) recovers onto `NEW_EMAIL` through every step.
 * Answers each step's response.
 */
export async function recoverAda(api: Api, email = NEW_EMAIL): Promise<RecoveryResponses> {
  await knowAdaNin(api);
  const { token, res: started } = await startRecovery(api);
  const bank = await recoveryStep(api, token, "bank", { bankCode: "058", accountNumber: "0123456789" });
  const identity = await recoveryStep(api, token, "identity", { kind: "nin", number: ADA_NIN });
  const contact = await recoveryStep(api, token, "contact", { contact: email });
  const code = await api.composed.services.fakes?.notifier.lastCode(email);
  if (!code) throw new Error("no recovery code sent");
  const verify = await recoveryStep(api, token, "verify", { code });
  return { started, bank, identity, contact, verify };
}
