import type { ScreeningProvider } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { expectWellFormedOutcome } from "./outcome.js";

type Make<T> = () => T | Promise<T>;

export interface ScreenPersonControls {
  /** Makes the provider answer with a result this system does not recognise for this last name. */
  setUnrecognisedResult?(lastName: string): Promise<void>;
}

export interface ScreenAddressControls {
  /** Makes the provider answer with a result this system does not recognise for this address. */
  setUnrecognisedResult?(address: string): Promise<void>;
}

/** Person screening. An adapter that implements only this operation passes this suite alone. */
export function screenPersonConformance(make: Make<Pick<ScreeningProvider, "screenPerson">>, name = "ScreeningProvider", controls: ScreenPersonControls = {}): void {
  describe(`ScreeningProvider.screenPerson conformance: ${name}`, () => {
    it("screenPerson is a well-formed Outcome, and an ok is clear, review or blocked", async () => {
      const p = await make();
      const r = await p.screenPerson({ name: { first: "Ada", middle: null, last: "Conformance" }, dob: null, country: "NG" });
      expectWellFormedOutcome(r);
      if (r.kind === "ok") expect(["clear", "review", "blocked"]).toContain(r.value.result);
    });

    if (controls.setUnrecognisedResult) {
      it("an unrecognised result is unknown, never ok", async () => {
        const p = await make();
        await controls.setUnrecognisedResult?.("Unrecognised");
        expect((await p.screenPerson({ name: { first: "Ada", middle: null, last: "Unrecognised" }, dob: null, country: "NG" })).kind).toBe("unknown");
      });
    }
  });
}

/** Address screening. An adapter that implements only this operation passes this suite alone. */
export function screenAddressConformance(make: Make<Pick<ScreeningProvider, "manifest" | "screenAddress">>, name = "ScreeningProvider", controls: ScreenAddressControls = {}): void {
  describe(`ScreeningProvider.screenAddress conformance: ${name}`, () => {
    it("manifest names a provider", async () => {
      expect((await make()).manifest.provider).toMatch(/\S/);
    });

    it("screenAddress is a well-formed Outcome, and an ok is clear or blocked", async () => {
      const p = await make();
      const r = await p.screenAddress({ chain: "base", address: `0x${"ab".repeat(20)}` });
      expectWellFormedOutcome(r);
      if (r.kind === "ok") expect(["clear", "blocked"]).toContain(r.value.result);
    });

    if (controls.setUnrecognisedResult) {
      it("an unrecognised result is unknown, never ok", async () => {
        const p = await make();
        const address = `0x${"cd".repeat(20)}`;
        await controls.setUnrecognisedResult?.(address);
        expect((await p.screenAddress({ chain: "base", address })).kind).toBe("unknown");
      });
    }
  });
}
