import type { SanctionsListSource } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { expectWellFormedOutcome } from "./outcome.js";

type Make<T> = () => T | Promise<T>;

export interface SanctionsSourceControls {
  /** Makes the next `fetchList` fail as the source can (a timeout, a 5xx...). */
  failNext?(): Promise<void>;
}

/** What every SanctionsListSource (fake or real) must do. Real adapters run it against a stubbed fetch. */
export function sanctionsSourceConformance(make: Make<SanctionsListSource>, name = "SanctionsListSource", controls: SanctionsSourceControls = {}): void {
  describe(`SanctionsListSource conformance: ${name}`, () => {
    it("fetchList is a well-formed Outcome", async () => {
      const s = await make();
      expect(s.manifest.provider).toMatch(/\S/);
      const r = await s.fetchList({ since: null });
      expectWellFormedOutcome(r);
      if (r.kind === "ok") expect(typeof r.value.changed).toBe("boolean");
    });

    it("every entry has a non-empty address and symbol", async () => {
      const r = await (await make()).fetchList({ since: null });
      if (r.kind !== "ok" || !r.value.changed) throw new Error(`expected a list, got ${r.kind}`);
      expect(r.value.entries.length).toBeGreaterThan(0);
      for (const e of r.value.entries) {
        expect(e.address.trim()).not.toBe("");
        expect(e.address).toBe(e.address.trim());
        expect(e.symbol.trim()).not.toBe("");
        expect(Number.isInteger(e.sdnUid)).toBe(true);
      }
    });

    it("fetching again with the returned version answers changed: false", async () => {
      const s = await make();
      const first = await s.fetchList({ since: null });
      if (first.kind !== "ok") throw new Error(`expected ok, got ${first.kind}`);
      const again = await s.fetchList({ since: first.value.version });
      expect(again).toMatchObject({ kind: "ok", value: { changed: false } });
    });

    it("a signal that is already aborted answers unknown", async () => {
      expect((await (await make()).fetchList({ since: null, signal: AbortSignal.abort() })).kind).toBe("unknown");
    });

    if (controls.failNext) {
      it("a failure is unknown, never rejected", async () => {
        const s = await make();
        await controls.failNext?.();
        expect((await s.fetchList({ since: null })).kind).toBe("unknown");
      });
    }
  });
}
