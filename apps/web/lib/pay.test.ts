import { describe, expect, it } from "vitest";
import { linkState, memberSince, prefillNote, receiptDate, SERIAL } from "./pay";

describe("memberSince", () => {
  it("names the month", () => {
    expect(memberSince("2026-03")).toBe("March 2026");
    expect(memberSince("2026-12")).toBe("December 2026");
  });
  it("is empty for anything else", () => {
    for (const v of ["", "2026-13", "2026-00", "March", "2026-3"]) expect(memberSince(v)).toBe("");
  });
});

describe("SERIAL", () => {
  it("accepts the receipt format and nothing else", () => {
    expect(SERIAL.test("STL-4Q7K-2291")).toBe(true);
    for (const v of ["STL-4Q7K-229", "stl-4q7k-2291", "STL-4I7K-2291", "STL-4Q7K-22911", "nonsense", ""]) expect(SERIAL.test(v)).toBe(false);
  });
});

describe("receiptDate", () => {
  it("is fixed to UTC", () => {
    expect(receiptDate("2026-11-16T12:04:00.000Z")).toBe("16 Nov 2026, 12:04 UTC");
  });
  it("is empty for a bad date", () => {
    expect(receiptDate("nope")).toBe("");
  });
});

describe("linkState", () => {
  const now = Date.parse("2026-11-16T12:00:00Z");
  it("keeps paid and closed", () => {
    expect(linkState({ status: "paid", expiresAt: null }, now)).toBe("paid");
    expect(linkState({ status: "closed", expiresAt: null }, now)).toBe("closed");
  });
  it("turns an open link past its expiry into expired", () => {
    expect(linkState({ status: "open", expiresAt: "2026-11-16T11:59:59Z" }, now)).toBe("expired");
    expect(linkState({ status: "open", expiresAt: "2026-11-17T00:00:00Z" }, now)).toBe("open");
    expect(linkState({ status: "open", expiresAt: null }, now)).toBe("open");
  });
});

describe("prefillNote", () => {
  it("keeps a clean note and drops anything else", () => {
    expect(prefillNote(" Logo design ")).toBe("Logo design");
    for (const v of [undefined, ["a", "b"], "", "   ", "x".repeat(81), "a\u0000b", "a\u200Bb", "a\nb"]) expect(prefillNote(v)).toBeUndefined();
  });
});
