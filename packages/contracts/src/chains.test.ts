import { describe, expect, it } from "vitest";
import { normalizeAddress } from "./chains.js";

describe("normalizeAddress", () => {
  it("lowercases EVM addresses", () => {
    expect(normalizeAddress("base", "0xAbC")).toBe("0xabc");
    expect(normalizeAddress("ethereum", "0xAbC")).toBe("0xabc");
    expect(normalizeAddress("bsc", "0xAbC")).toBe("0xabc");
  });
  it("leaves solana unchanged", () => {
    expect(normalizeAddress("solana", "9HAMdn")).toBe("9HAMdn");
  });
});
