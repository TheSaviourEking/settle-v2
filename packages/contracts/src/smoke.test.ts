import { expect, it } from "vitest";

it("does bigint arithmetic", () => {
  expect(1n + 1n).toBe(2n);
});
