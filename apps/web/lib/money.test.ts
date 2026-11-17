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

describe("comma amounts", () => {
  it("reads a comma before 1-2 final digits as a decimal separator", () => {
    expect(centsToMicros("1,25")).toBe("1250000");
    expect(centsToMicros("400,5")).toBe("400500000");
    expect(dollarsToMicros("1,25")).toBe("1250000");
    expect(dollarsToMicros("400,5")).toBe("400500000");
    expect(dollarsToMicros("$12,50")).toBe("12500000");
    expect(dollarsToMicros("0,5")).toBe("500000");
  });
  it("accepts comma thousands, with or without a dot decimal", () => {
    for (const f of [centsToMicros, dollarsToMicros]) {
      expect(f("1,234.56")).toBe("1234560000");
      expect(f("1,234")).toBe("1234000000");
      expect(f("12,345,678")).toBe("12345678000000");
    }
  });
  it("rejects ambiguous or malformed commas", () => {
    for (const bad of ["1,2345", "1.234,56", "1,23,4", ",5", "1,", "1,,25", "12,34,567", "1,234,5", "0,500", "0,123", "01,234", "1,25.5", "1234,567.8,9"]) {
      expect(dollarsToMicros(bad), bad).toBeUndefined();
      expect(centsToMicros(bad), bad).toBeUndefined();
    }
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
