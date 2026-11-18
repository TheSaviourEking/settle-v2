import type { AddressWatcher } from "@settle/ports";
import { describe, expect, it } from "vitest";

export interface AddressWatcherControls {
  /** Addresses the implementation has registered for `chain`, as observed by the test. */
  watched(chain: "base"): string[] | Promise<string[]>;
}

export function describeAddressWatcherConformance(
  name: string,
  makeWatcher: () => AddressWatcher | Promise<AddressWatcher>,
  controls: AddressWatcherControls,
): void {
  describe(`AddressWatcher conformance: ${name}`, () => {
    const A = `0x${"a1".repeat(20)}`;
    const B = `0x${"b2".repeat(20)}`;

    it("registers addresses", async () => {
      const w = await makeWatcher();
      expect((await w.watch("base", [A, B])).kind).toBe("ok");
      expect(await controls.watched("base")).toEqual([A, B]);
    });

    it("watching an already watched address is a no-op", async () => {
      const w = await makeWatcher();
      await w.watch("base", [A]);
      expect((await w.watch("base", [A])).kind).toBe("ok");
      expect(await controls.watched("base")).toEqual([A]);
    });
  });
}
