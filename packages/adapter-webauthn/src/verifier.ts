import { ok, rejected, type Outcome } from "@settle/contracts";
import type { PasskeyVerifier } from "@settle/ports";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { decodeAttestationObject, isoBase64URL, parseAuthenticatorData } from "@simplewebauthn/server/helpers";

/** How long the browser may take over a ceremony; the challenge itself lasts `ADMIN_SESSION.challengeMs`. */
const CEREMONY_TIMEOUT_MS = 300_000;

const B64URL = /^[A-Za-z0-9_-]+$/;
const isB64url = (v: unknown): v is string => typeof v === "string" && v.length > 0 && B64URL.test(v);

/** The parts of a response this adapter reads itself; the library checks the rest. */
type Shaped = { id: string; rawId: string; type: "public-key"; response: Record<string, unknown>; authenticatorAttachment?: unknown };
function shaped(response: unknown): Shaped | null {
  const r = response as Partial<Shaped> | null;
  if (typeof r !== "object" || r === null || !isB64url(r.id) || r.rawId !== r.id || r.type !== "public-key") return null;
  if (typeof r.response !== "object" || r.response === null) return null;
  return r as Shaped;
}

const bad = <T>(): Outcome<T> => rejected("INVALID_RESPONSE", "The passkey response could not be read.");
const noUv = <T>(): Outcome<T> => rejected("UV_REQUIRED", "The passkey did not verify the user.");
const failed = <T>(): Outcome<T> => rejected("VERIFICATION_FAILED", "The passkey response did not verify.");

/** The UV flag of the authenticator data, or null when it cannot be read. */
function uvOf(authData: Uint8Array): boolean | null {
  try {
    return parseAuthenticatorData(new Uint8Array(authData)).flags.uv;
  } catch {
    return null;
  }
}

function utf8OrNull(b64: unknown): string | null {
  if (!isB64url(b64)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(isoBase64URL.toBuffer(b64));
  } catch {
    return null;
  }
}

/**
 * The real `PasskeyVerifier` over `@simplewebauthn/server` (pinned exactly), used in every mode: it is local crypto,
 * not a provider. User verification is required, credentials are discoverable and attestation is "none" (D14). It
 * never logs and never throws on a bad response: every failure is `rejected` with a short code, never the library's
 * message (which can quote a challenge).
 */
export function createWebAuthnVerifier(): PasskeyVerifier {
  return {
    async registrationOptions(i) {
      const options = await generateRegistrationOptions({
        rpName: i.rpName,
        rpID: i.rpId,
        userName: i.user.name,
        userID: new TextEncoder().encode(i.user.id),
        userDisplayName: i.user.displayName,
        attestationType: "none",
        excludeCredentials: i.exclude.map((id) => ({ id })),
        authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
        timeout: CEREMONY_TIMEOUT_MS,
      });
      return { options, challenge: options.challenge };
    },

    async verifyRegistration(i) {
      const r = shaped(i.response);
      const attestation = r?.response["attestationObject"];
      if (!r || !isB64url(attestation) || !isB64url(r.response["clientDataJSON"])) return bad();
      let uv: boolean | null;
      try {
        uv = uvOf(decodeAttestationObject(isoBase64URL.toBuffer(attestation)).get("authData"));
      } catch {
        return bad();
      }
      if (uv === null) return bad();
      if (!uv) return noUv();
      try {
        const v = await verifyRegistrationResponse({
          response: i.response as RegistrationResponseJSON,
          expectedChallenge: i.challenge,
          expectedOrigin: i.origin,
          expectedRPID: i.rpId,
          requireUserVerification: true,
        });
        if (!v.verified) return failed();
        const { credential } = v.registrationInfo;
        const transports = r.response["transports"];
        const attachment = r.authenticatorAttachment;
        return ok({
          credentialId: credential.id,
          publicKey: new Uint8Array(credential.publicKey),
          signCount: credential.counter,
          transports: Array.isArray(transports) ? transports.filter((x): x is string => typeof x === "string") : [],
          attachment: attachment === "platform" || attachment === "cross-platform" ? attachment : null,
        });
      } catch {
        return failed();
      }
    },

    async authenticationOptions(i) {
      const options = await generateAuthenticationOptions({
        rpID: i.rpId,
        allowCredentials: (i.allow ?? []).map((id) => ({ id })),
        userVerification: "required",
        timeout: CEREMONY_TIMEOUT_MS,
      });
      return { options, challenge: options.challenge };
    },

    async verifyAuthentication(i) {
      const r = shaped(i.response);
      const authData = r?.response["authenticatorData"];
      if (!r || !isB64url(authData) || !isB64url(r.response["clientDataJSON"]) || !isB64url(r.response["signature"])) return bad();
      if (r.id !== i.credential.id) return rejected("CREDENTIAL_MISMATCH", "The response is from another passkey.");
      const uv = uvOf(isoBase64URL.toBuffer(authData));
      if (uv === null) return bad();
      if (!uv) return noUv();
      let newCounter: number;
      try {
        const v = await verifyAuthenticationResponse({
          response: i.response as AuthenticationResponseJSON,
          expectedChallenge: i.challenge,
          expectedOrigin: i.origin,
          expectedRPID: i.rpId,
          // Counter 0 turns off the library's counter check, which runs before the signature is checked: a forged
          // response must not raise a cloned-key alert. The counter is checked below, once the signature verified.
          credential: { id: i.credential.id, publicKey: new Uint8Array(i.credential.publicKey), counter: 0 },
          requireUserVerification: true,
        });
        if (!v.verified) return failed();
        newCounter = v.authenticationInfo.newCounter;
      } catch {
        return failed();
      }
      if ((newCounter > 0 || i.credential.signCount > 0) && newCounter <= i.credential.signCount) {
        return rejected("COUNTER_REGRESSED", "The passkey's counter did not increase.");
      }
      const handle = r.response["userHandle"];
      if (handle === undefined || handle === null || handle === "") return ok({ signCount: newCounter, userHandle: null });
      const userHandle = utf8OrNull(handle);
      return userHandle === null ? bad() : ok({ signCount: newCounter, userHandle });
    },
  };
}
