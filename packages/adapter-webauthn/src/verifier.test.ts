import { passkeysConformance } from "@settle/fakes/conformance";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createWebAuthnVerifier } from "./verifier.js";

/**
 * Recorded once with a software authenticator (P-256, ES256, attestation "none", RP `admin.settle.test`): a
 * registration, an assertion with user verification and counter 5, and one without the UV flag (counter 6), by
 * `scripts/record-fixtures.mjs`. No test calls a live service.
 */
type Ceremony = { challenge: string; origin: string; rpId: string; response: { id: string; response: Record<string, string> } & Record<string, unknown> };
const F = JSON.parse(readFileSync(new URL("./fixtures/passkey.json", import.meta.url), "utf8")) as {
  adminId: string;
  registration: Ceremony;
  assertion: Ceremony & { signCount: number };
  assertionNoUv: Ceremony & { signCount: number };
};
const { registration: REG, assertion: ASSERT, assertionNoUv: NO_UV } = F;
const verifier = createWebAuthnVerifier();

async function credential() {
  const r = await verifier.verifyRegistration(REG);
  if (r.kind !== "ok") throw new Error("the recorded registration did not verify");
  return { id: r.value.credentialId, publicKey: r.value.publicKey, signCount: 0 };
}

describe("WebAuthn verifier", () => {
  it("a recorded registration verifies", async () => {
    const r = await verifier.verifyRegistration(REG);
    expect(r).toMatchObject({ kind: "ok", value: { credentialId: REG.response.id, signCount: 0, transports: ["hybrid", "internal"], attachment: "platform" } });
    if (r.kind === "ok") expect(r.value.publicKey.length).toBeGreaterThan(64);
  });

  it("a recorded assertion verifies, with its counter and the admin's id as the user handle", async () => {
    const r = await verifier.verifyAuthentication({ ...ASSERT, credential: await credential() });
    expect(r).toEqual({ kind: "ok", value: { signCount: 5, userHandle: F.adminId } });
  });

  it("an assertion without user verification is rejected", async () => {
    expect(await verifier.verifyAuthentication({ ...NO_UV, credential: await credential() })).toMatchObject({ kind: "rejected", code: "UV_REQUIRED" });
  });

  it("a registration or assertion for another challenge, origin or RP is rejected", async () => {
    const other = "b3RoZXItY2hhbGxlbmdlLW90aGVyLWNoYWxsZW5nZQ";
    expect(await verifier.verifyRegistration({ ...REG, challenge: other })).toMatchObject({ kind: "rejected" });
    expect(await verifier.verifyRegistration({ ...REG, origin: "https://evil.test" })).toMatchObject({ kind: "rejected" });
    const cred = await credential();
    expect(await verifier.verifyAuthentication({ ...ASSERT, challenge: other, credential: cred })).toMatchObject({ kind: "rejected" });
    expect(await verifier.verifyAuthentication({ ...ASSERT, rpId: "settle.test", credential: cred })).toMatchObject({ kind: "rejected" });
  });

  it("a tampered signature, another credential's key or another credential id is rejected", async () => {
    const cred = await credential();
    const sig = Buffer.from(ASSERT.response.response["signature"] ?? "", "base64url");
    sig[sig.length - 1] = (sig[sig.length - 1] ?? 0) ^ 1;
    const tampered = { ...ASSERT.response, response: { ...ASSERT.response.response, signature: sig.toString("base64url") } };
    expect(await verifier.verifyAuthentication({ ...ASSERT, response: tampered, credential: cred })).toMatchObject({ kind: "rejected" });
    const otherKey = new Uint8Array(cred.publicKey);
    otherKey[otherKey.length - 1] = (otherKey[otherKey.length - 1] ?? 0) ^ 1;
    expect(await verifier.verifyAuthentication({ ...ASSERT, credential: { ...cred, publicKey: otherKey } })).toMatchObject({ kind: "rejected" });
    expect(await verifier.verifyAuthentication({ ...ASSERT, credential: { ...cred, id: "b3RoZXI" } })).toMatchObject({ kind: "rejected", code: "CREDENTIAL_MISMATCH" });
  });

  it("checks the counter only after the signature: a forged low counter is a bad signature, not a regression", async () => {
    const cred = { ...(await credential()), signCount: 9 };
    const sig = Buffer.from(ASSERT.response.response["signature"] ?? "", "base64url");
    sig[sig.length - 1] = (sig[sig.length - 1] ?? 0) ^ 1;
    const forged = { ...ASSERT.response, response: { ...ASSERT.response.response, signature: sig.toString("base64url") } };
    const r = await verifier.verifyAuthentication({ ...ASSERT, response: forged, credential: cred });
    expect(r.kind).toBe("rejected");
    if (r.kind === "rejected") expect(r.code).not.toBe("COUNTER_REGRESSED");
    expect(await verifier.verifyAuthentication({ ...ASSERT, credential: cred })).toMatchObject({ kind: "rejected", code: "COUNTER_REGRESSED" });
  });

  it("registration options carry the admin's id, the RP and the credentials to exclude", async () => {
    const { options, challenge } = await verifier.registrationOptions({
      rpId: "admin.settle.test",
      rpName: "Settle Admin",
      user: { id: F.adminId, name: "ada@settle.test", displayName: "Ada" },
      exclude: [REG.response.id],
    });
    expect(options).toMatchObject({
      challenge,
      rp: { id: "admin.settle.test", name: "Settle Admin" },
      user: { id: Buffer.from(F.adminId).toString("base64url"), name: "ada@settle.test", displayName: "Ada" },
      attestation: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      excludeCredentials: [expect.objectContaining({ id: REG.response.id })],
    });
  });
});

passkeysConformance(() => createWebAuthnVerifier(), "WebAuthn adapter (recorded)", {
  registration: () => REG,
  assertion: () => ASSERT,
  assertionWithoutUv: () => NO_UV,
});
