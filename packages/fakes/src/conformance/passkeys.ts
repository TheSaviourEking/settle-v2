import type { PasskeyVerifier } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { expectWellFormedOutcome } from "./outcome.js";

/** A response with the challenge, origin and RP it was made for. */
export type PasskeyCeremony = { response: unknown; challenge: string; origin: string; rpId: string };

export interface PasskeyControls {
  /** A registration (with user verification) of one credential. */
  registration(): PasskeyCeremony | Promise<PasskeyCeremony>;
  /** An assertion by that credential, with user verification, and the counter it carries (above zero). */
  assertion(): (PasskeyCeremony & { signCount: number }) | Promise<PasskeyCeremony & { signCount: number }>;
  /** An assertion by that credential without the UV flag. */
  assertionWithoutUv(): PasskeyCeremony | Promise<PasskeyCeremony>;
}

const RP = "admin.settle.test";
const USER = { id: "0192f0a0-0000-7000-8000-0000000000a1", name: "ada@settle.test", displayName: "Ada" };
type Options = Record<string, unknown> & { challenge?: unknown; authenticatorSelection?: Record<string, unknown> };

/** What every PasskeyVerifier (the fake or the real adapter, on its recorded fixtures) must do. */
export function passkeysConformance(make: () => PasskeyVerifier | Promise<PasskeyVerifier>, name: string, controls: PasskeyControls): void {
  describe(`PasskeyVerifier conformance: ${name}`, () => {
    async function registered(p: PasskeyVerifier) {
      const r = await p.verifyRegistration(await controls.registration());
      if (r.kind !== "ok") throw new Error(`registration did not verify: ${r.kind === "rejected" ? r.code : r.evidence}`);
      return r.value;
    }

    it("registration options ask for a discoverable credential, user verification and no attestation", async () => {
      const p = await make();
      const { options, challenge } = await p.registrationOptions({ rpId: RP, rpName: "Settle Admin", user: USER, exclude: ["Y3JlZC1h"] });
      const o = options as Options;
      expect(challenge).toMatch(/^[A-Za-z0-9_-]{16,}$/);
      expect(o.challenge).toBe(challenge);
      expect(o).toMatchObject({ rp: { id: RP, name: "Settle Admin" }, attestation: "none", authenticatorSelection: { residentKey: "required", userVerification: "required" } });
      expect(o["excludeCredentials"]).toEqual([expect.objectContaining({ id: "Y3JlZC1h" })]);
    });

    it("authentication options require user verification and list only the allowed credentials", async () => {
      const p = await make();
      const open = await p.authenticationOptions({ rpId: RP });
      expect(open.options).toMatchObject({ challenge: open.challenge, rpId: RP, userVerification: "required" });
      expect((open.options as Options)["allowCredentials"] ?? []).toEqual([]);
      const allowed = await p.authenticationOptions({ rpId: RP, allow: ["Y3JlZC1h"] });
      expect((allowed.options as Options)["allowCredentials"]).toEqual([expect.objectContaining({ id: "Y3JlZC1h" })]);
    });

    it("every ceremony gets a fresh challenge", async () => {
      const p = await make();
      const a = await p.authenticationOptions({ rpId: RP });
      const b = await p.authenticationOptions({ rpId: RP });
      const c = await p.registrationOptions({ rpId: RP, rpName: "Settle Admin", user: USER, exclude: [] });
      expect(new Set([a.challenge, b.challenge, c.challenge]).size).toBe(3);
    });

    it("a registration verifies to a credential", async () => {
      const v = await registered(await make());
      expect(v.credentialId).toMatch(/\S/);
      expect(v.publicKey).toBeInstanceOf(Uint8Array);
      expect(v.publicKey.length).toBeGreaterThan(0);
      expect(Number.isInteger(v.signCount) && v.signCount >= 0).toBe(true);
      expect(Array.isArray(v.transports)).toBe(true);
      expect([null, "platform", "cross-platform"]).toContain(v.attachment);
    });

    it("an assertion by the registered credential verifies with its counter", async () => {
      const p = await make();
      const cred = await registered(p);
      const a = await controls.assertion();
      const r = await p.verifyAuthentication({ ...a, credential: { id: cred.credentialId, publicKey: cred.publicKey, signCount: 0 } });
      expect(r).toMatchObject({ kind: "ok", value: { signCount: a.signCount } });
    });

    it("an assertion without user verification is rejected UV_REQUIRED", async () => {
      const p = await make();
      const cred = await registered(p);
      const r = await p.verifyAuthentication({ ...(await controls.assertionWithoutUv()), credential: { id: cred.credentialId, publicKey: cred.publicKey, signCount: 0 } });
      expect(r).toMatchObject({ kind: "rejected", code: "UV_REQUIRED" });
    });

    it("an assertion whose counter does not increase is rejected COUNTER_REGRESSED", async () => {
      const p = await make();
      const cred = await registered(p);
      const a = await controls.assertion();
      const r = await p.verifyAuthentication({ ...a, credential: { id: cred.credentialId, publicKey: cred.publicKey, signCount: a.signCount } });
      expect(r).toMatchObject({ kind: "rejected", code: "COUNTER_REGRESSED" });
    });

    it("a malformed response is rejected, never thrown", async () => {
      const p = await make();
      const cred = await registered(p);
      for (const response of [null, "x", { id: 1 }, {}]) {
        const reg = await p.verifyRegistration({ response, challenge: "Y2hhbGxlbmdl", origin: `https://${RP}`, rpId: RP });
        expectWellFormedOutcome(reg);
        expect(reg.kind).toBe("rejected");
        const auth = await p.verifyAuthentication({ response, challenge: "Y2hhbGxlbmdl", origin: `https://${RP}`, rpId: RP, credential: { id: cred.credentialId, publicKey: cred.publicKey, signCount: 0 } });
        expectWellFormedOutcome(auth);
        expect(auth.kind).toBe("rejected");
      }
    });
  });
}
