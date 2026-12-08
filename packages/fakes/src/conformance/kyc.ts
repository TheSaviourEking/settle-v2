import type { KycProvider } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { expectWellFormedOutcome } from "./outcome.js";

const IMAGE = new Uint8Array([0xff, 0xd8, 0xff]);

/** What every KycProvider (fake or real) must do. Real adapters run it against their recorded fixtures. */
export function kycConformance(make: () => KycProvider | Promise<KycProvider>, name = "KycProvider"): void {
  describe(`KycProvider conformance: ${name}`, () => {
    it("manifest names a provider and its capabilities", async () => {
      const p = await make();
      expect(p.manifest.provider).toMatch(/\S/);
      expect(Array.isArray(p.manifest.idKinds)).toBe(true);
      expect(typeof p.manifest.documents).toBe("boolean");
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
  });
}
