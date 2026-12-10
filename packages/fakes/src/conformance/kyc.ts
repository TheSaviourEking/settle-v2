import type { KycProvider } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { expectWellFormedOutcome } from "./outcome.js";

const IMAGE = new Uint8Array([0xff, 0xd8, 0xff]);

export interface KycControls {
  /** Makes an identity exist at the provider and returns the lookup input for it. */
  seedIdentity?(): Promise<{ kind: "bvn" | "nin"; number: string }>;
  /** Returns a lookup input whose lookup the provider cannot answer (it times out). */
  setLookupTimeout?(): Promise<{ kind: "bvn" | "nin"; number: string }>;
  /** Makes an existing document check report a status this system does not recognise. */
  setUnrecognisedDocumentStatus?(providerRef: string): Promise<void>;
  /** Returns a BVN whose confirmation the provider cannot answer (it times out). */
  setConfirmTimeout?(): Promise<string>;
}

const PERSON = { first: "Ada", middle: null, last: "Okonkwo" };

/** What every KycProvider (fake or real) must do. Real adapters run it against their recorded fixtures. */
export function kycConformance(make: () => KycProvider | Promise<KycProvider>, name = "KycProvider", controls: KycControls = {}): void {
  describe(`KycProvider conformance: ${name}`, () => {
    it("manifest names a provider and its capabilities", async () => {
      const p = await make();
      expect(p.manifest.provider).toMatch(/\S/);
      expect(Array.isArray(p.manifest.idKinds)).toBe(true);
      expect(typeof p.manifest.documents).toBe("boolean");
      expect(typeof p.manifest.documentNames).toBe("boolean");
    });

    it("manifest.confirmKinds is a subset of [\"bvn\"]", async () => {
      const p = await make();
      expect(Array.isArray(p.manifest.confirmKinds)).toBe(true);
      for (const k of p.manifest.confirmKinds) expect(["bvn"]).toContain(k);
    });

    it("confirmId is a well-formed Outcome, and an ok has boolean firstName.match and lastName.match", async () => {
      const p = await make();
      const r = await p.confirmId({ kind: "bvn", number: "00000000001", name: PERSON, dob: "1990-01-01" });
      expectWellFormedOutcome(r);
      if (r.kind === "ok") {
        expect(typeof r.value.firstName.match).toBe("boolean");
        expect(typeof r.value.lastName.match).toBe("boolean");
        for (const f of [r.value.firstName, r.value.lastName, ...(r.value.dob ? [r.value.dob] : [])]) {
          if (f.confidence !== null) expect(f.confidence >= 0 && f.confidence <= 100).toBe(true);
        }
      }
    });

    it("lookupId is always a well-formed Outcome", async () => {
      const p = await make();
      for (const kind of ["bvn", "nin"] as const) {
        const r = await p.lookupId({ kind, number: "00000000001" });
        expectWellFormedOutcome(r);
        if (r.kind === "ok") {
          expect(r.value.name.first).toMatch(/\S/);
          expect(r.value.name.last).toMatch(/\S/);
        }
      }
    });

    it("submitDocument is a well-formed Outcome, and an ok carries a providerRef", async () => {
      const p = await make();
      const r = await p.submitDocument({ ref: "conformance-ref", front: IMAGE, selfie: IMAGE });
      expectWellFormedOutcome(r);
      if (r.kind === "ok") expect(r.value.providerRef).toMatch(/\S/);
    });

    it("documentResult on an unknown ref is rejected or unknown, and never throws", async () => {
      const p = await make();
      const r = await p.documentResult("doc_conformance-never-submitted");
      expectWellFormedOutcome(r);
      expect(["rejected", "unknown"]).toContain(r.kind);
    });

    const { seedIdentity, setLookupTimeout, setUnrecognisedDocumentStatus, setConfirmTimeout } = controls;
    if (setConfirmTimeout) {
      it("a confirmation that times out is unknown, never ok", async () => {
        const p = await make();
        expect((await p.confirmId({ kind: "bvn", number: await setConfirmTimeout(), name: PERSON, dob: null })).kind).toBe("unknown");
      });
    }
    if (seedIdentity) {
      it("an existing identity is ok with a non-empty first and last name", async () => {
        const p = await make();
        const r = await p.lookupId(await seedIdentity());
        expect(r.kind).toBe("ok");
        if (r.kind === "ok") {
          expect(r.value.name.first).toMatch(/\S/);
          expect(r.value.name.last).toMatch(/\S/);
        }
      });
    }
    if (setLookupTimeout) {
      it("a lookup that times out is unknown, never ok", async () => {
        const p = await make();
        expect((await p.lookupId(await setLookupTimeout())).kind).toBe("unknown");
      });
    }
    if (setUnrecognisedDocumentStatus) {
      it("an unrecognised document status is unknown, never ok", async () => {
        const p = await make();
        const sub = await p.submitDocument({ ref: "conformance-unrecognised", front: IMAGE, selfie: IMAGE });
        if (sub.kind !== "ok") throw new Error("expected the submission to be ok");
        await setUnrecognisedDocumentStatus(sub.value.providerRef);
        expect((await p.documentResult(sub.value.providerRef)).kind).toBe("unknown");
      });
    }
  });
}
