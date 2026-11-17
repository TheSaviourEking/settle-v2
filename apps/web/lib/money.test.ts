import { describe, expect, it } from "vitest";
import { centsToMicros, dollarsToMicros, sendLine, sendPlain, toUsd } from "./money";

describe("dollarsToMicros", () => {
  it("converts whole and fractional dollars exactly", () => {
    expect(dollarsToMicros("400")).toBe("400000000");
    expect(dollarsToMicros("$1,250.25")).toBe("1250250000");
    expect(dollarsToMicros("0.000001")).toBe("1");
  });
  it("rejects anything that is not an amount", () => {
    for (const bad of ["", "abc", "-5", "1.2.3", "1e3", "1.1234567", "12345678901234567"]) expect(dollarsToMicros(bad)).toBeUndefined();
  });
  it("keeps amounts beyond Number's exact range", () => {
    expect(dollarsToMicros("9007199254.740993")).toBe("9007199254740993");
    expect(toUsd("9007199254740993")).toBe(9007199254740993n);
  });
});

describe("centsToMicros", () => {
  it("takes at most 2 decimals", () => {
    expect(centsToMicros("400")).toBe("400000000");
    expect(centsToMicros("1,250.25")).toBe("1250250000");
    expect(centsToMicros("10.5")).toBe("10500000");
    for (const bad of ["10.005", "0.000001", "10.123", "abc", ""]) expect(centsToMicros(bad)).toBeUndefined();
  });
});

describe("what the payer sends", () => {
  it("round-trips to the exact micros", () => {
    for (const micros of ["400000000", "1250250000", "1000000", "999990000", "123456780000", "10010000"]) {
      expect(dollarsToMicros(sendLine(micros).replace(" USDC", ""))).toBe(micros);
      expect(dollarsToMicros(sendPlain(micros))).toBe(micros);
    }
    expect(sendLine("1250250000")).toBe("1,250.25 USDC");
    expect(sendPlain("1250250000")).toBe("1250.25");
  });
});
