import { describe, expect, it } from "vitest";
import { retryDelay } from "./useActivity";

describe("retryDelay", () => {
  it("backs off 1 s, 2 s, 4 s and stops growing at 30 s", () => {
    expect([0, 1, 2, 3, 4].map(retryDelay)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
    expect(retryDelay(5)).toBe(30_000);
    expect(retryDelay(50)).toBe(30_000);
  });
});
