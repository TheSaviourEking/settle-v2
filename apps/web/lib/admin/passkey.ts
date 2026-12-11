import type { AdminMe, AdminRole } from "@settle/contracts";
import { startAuthentication, startRegistration, type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { adminPost } from "./api";

/**
 * The console's passkeys, through the browser's WebAuthn (`@simplewebauthn/browser`). Every call is a POST: no token,
 * challenge or key ever travels in a URL.
 */

type Started<O> = { challengeId: string; options: O };

/** What opening an invite says (and the registration it starts): `POST /v1/join/options`. */
export type JoinInvite = Started<PublicKeyCredentialCreationOptionsJSON> & { name: string; role: AdminRole; inviter: string };

/** Signs in with any of the admin's passkeys (discoverable credentials). */
export async function passkeySignIn(): Promise<AdminMe> {
  const s = await adminPost<Started<PublicKeyCredentialRequestOptionsJSON>>("/auth/options");
  const response = await startAuthentication({ optionsJSON: s.options });
  return (await adminPost<{ admin: AdminMe }>("/auth/verify", { challengeId: s.challengeId, response })).admin;
}

/** Opens an invite: who sent it, the role, and the registration challenge. The token goes in the body only. */
export const openInvite = (token: string): Promise<JoinInvite> => adminPost<JoinInvite>("/join/options", { token });

/** Creates the invited admin's first passkey and signs them in. Uses `invite` when the page already opened it. */
export async function passkeyJoin(token: string, invite?: JoinInvite): Promise<AdminMe> {
  const opened = invite ?? (await openInvite(token));
  const response = await startRegistration({ optionsJSON: opened.options });
  return (await adminPost<{ admin: AdminMe }>("/join/verify", { token, challengeId: opened.challengeId, response })).admin;
}

/** "Confirm it's you": a fresh passkey check for the next 5 minutes of changes. Answers the new `sudoUntil`. */
export async function passkeySudo(): Promise<string> {
  const s = await adminPost<Started<PublicKeyCredentialRequestOptionsJSON>>("/sudo/options");
  const response = await startAuthentication({ optionsJSON: s.options });
  return (await adminPost<{ sudoUntil: string }>("/sudo/verify", { challengeId: s.challengeId, response })).sudoUntil;
}

/** Adds another passkey to the signed-in admin, under `name`. */
export async function passkeyAdd(name: string): Promise<{ passkeyId: string }> {
  const s = await adminPost<Started<PublicKeyCredentialCreationOptionsJSON>>("/passkeys/options");
  const response = await startRegistration({ optionsJSON: s.options });
  return adminPost<{ passkeyId: string }>("/passkeys/verify", { challengeId: s.challengeId, response, name });
}

/**
 * True when the admin closed or let the browser's passkey prompt time out (`NotAllowedError`, or the library's abort):
 * the page says to try again, not that the passkey failed.
 */
export function passkeyCancelled(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return e.name === "NotAllowedError" || e.name === "AbortError" || (e as { code?: unknown }).code === "ERROR_CEREMONY_ABORTED";
}
