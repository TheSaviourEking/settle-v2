import { describe, expect, it } from "vitest";
import { rollDigits } from "./roll.js";

const changedChars = (from: string, to: string) =>
  rollDigits(from, to)
    .filter((d) => d.changed)
    .map((d) => d.char);

describe("rollDigits", () => {
  it("returns one entry per character of the new value", () => {
    expect(rollDigits("$1.00", "$2.00").map((d) => d.char).join("")).toBe("$2.00");
  });

  it("marks only changed positions", () => {
    expect(changedChars("$1,248.50", "$1,648.50")).toEqual(["6"]);
    expect(changedChars("$1,648.50", "$1,648.50")).toEqual([]);
  });

  it("aligns from the right so cents stay put when a digit is added", () => {
    const out = rollDigits("$999.50", "$1,000.50");
    expect(out.slice(-3).every((d) => !d.changed)).toBe(true);
    expect(out[1]).toEqual({ char: "1", changed: true });
  });

  it("marks everything as changed when there was no previous value", () => {
    expect(rollDigits("", "$1.00").every((d) => d.changed)).toBe(true);
  });
});
