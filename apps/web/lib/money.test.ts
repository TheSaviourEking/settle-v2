import { describe, expect, it } from "vitest";
import { dollarsToMicros, toUsd } from "./money";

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
