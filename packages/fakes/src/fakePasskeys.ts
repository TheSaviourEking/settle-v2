import { ok, rejected } from "@settle/contracts";
import type { PasskeyVerifier } from "@settle/ports";
import { randomBytes } from "node:crypto";

/**
 * A fake passkey response: `fake` names the credential, `counter` is the authenticator's sign counter and `uv` whether
 * the user was verified. `id` carries the credential id too, as a real response's standard `id` field does.
 */
export type FakePasskeyResponse = { id: string; fake: string; counter: number; uv: boolean };

/** A response the fake verifier accepts for `credentialId` (registration or assertion alike). */
export const fakePasskey = (credentialId: string, o: { counter?: number; uv?: boolean } = {}): FakePasskeyResponse => ({
  id: credentialId,
  fake: credentialId,
  counter: o.counter ?? 0,
  uv: o.uv ?? true,
});

/** The fake's "public key" of a credential: derived from its id, so an assertion checks against what was stored. */
const keyOf = (credentialId: string): Uint8Array => new TextEncoder().encode(`fake-public-key:${credentialId}`);
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

function parse(response: unknown): FakePasskeyResponse | null {
  const r = response as Partial<FakePasskeyResponse> | null;
  if (typeof r !== "object" || r === null) return null;
  if (typeof r.fake !== "string" || r.fake === "" || r.id !== r.fake) return null;
  if (typeof r.counter !== "number" || !Number.isInteger(r.counter) || r.counter < 0 || typeof r.uv !== "boolean") return null;
  return { id: r.fake, fake: r.fake, counter: r.counter, uv: r.uv };
}

const challenge = (): string => randomBytes(32).toString("base64url");

/**
 * For unit tests only: passkeys are local crypto, so every mode uses the real adapter (`@settle/adapter-webauthn`).
 * The options mirror the real adapter's shape. Responses are `FakePasskeyResponse`s (see `fakePasskey`); the fake does
 * not bind a response to its challenge, so single use is the caller's (`takeChallenge`). It applies the same UV and
 * counter rules as the real adapter.
 */
export function createFakePasskeys(): PasskeyVerifier {
  return {
    async registrationOptions(i) {
      const c = challenge();
      return {
        challenge: c,
        options: {
          challenge: c,
          rp: { id: i.rpId, name: i.rpName },
          user: { id: Buffer.from(i.user.id).toString("base64url"), name: i.user.name, displayName: i.user.displayName },
          attestation: "none",
          authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
          excludeCredentials: i.exclude.map((id) => ({ id, type: "public-key" })),
        },
      };
    },

    async verifyRegistration(i) {
      const r = parse(i.response);
      if (!r) return rejected("INVALID_RESPONSE", "The passkey response could not be read.");
      if (!r.uv) return rejected("UV_REQUIRED", "The passkey did not verify the user.");
      return ok({ credentialId: r.fake, publicKey: keyOf(r.fake), signCount: r.counter, transports: ["internal"], attachment: "platform" });
    },

    async authenticationOptions(i) {
      const c = challenge();
      return {
        challenge: c,
        options: { challenge: c, rpId: i.rpId, userVerification: "required", allowCredentials: (i.allow ?? []).map((id) => ({ id, type: "public-key" })) },
      };
    },

    async verifyAuthentication(i) {
      const r = parse(i.response);
      if (!r) return rejected("INVALID_RESPONSE", "The passkey response could not be read.");
      if (r.fake !== i.credential.id || !sameBytes(keyOf(r.fake), i.credential.publicKey)) return rejected("SIGNATURE_INVALID", "The passkey signature did not verify.");
      if (!r.uv) return rejected("UV_REQUIRED", "The passkey did not verify the user.");
      if ((r.counter > 0 || i.credential.signCount > 0) && r.counter <= i.credential.signCount) {
        return rejected("COUNTER_REGRESSED", "The passkey's counter did not increase.");
      }
      return ok({ signCount: r.counter, userHandle: null });
    },
  };
}
