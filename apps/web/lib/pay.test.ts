import { describe, expect, it } from "vitest";
import { linkState, memberSince, trustRows, payerError, prefillNote, receiptDate, SERIAL, SLUG_PATH, USERNAME_PATH } from "./pay";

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
  it("is Lagos time, as the emails are", () => {
    expect(receiptDate("2026-11-16T12:04:00.000Z")).toBe("16 Nov 2026, 13:04 Lagos time");
    expect(receiptDate("2026-12-31T23:30:00.000Z")).toBe("1 Jan 2027, 00:30 Lagos time");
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

describe("path segments", () => {
  it("accepts only a username or slug shape", () => {
    expect(USERNAME_PATH.test("Ada_1")).toBe(true);
    for (const v of ["..", "%2E%2E", "a", "9ada", "ada/x", "a".repeat(21), "ada?x"]) expect(USERNAME_PATH.test(v)).toBe(false);
    expect(SLUG_PATH.test("abcd2345")).toBe(true);
    for (const v of ["abcd234", "abcd23456", "ABCD2345", "abcdi234", "abcd/234", ".."]) expect(SLUG_PATH.test(v)).toBe(false);
  });
});

describe("payerError", () => {
  it("uses fixed copy for everything but VALIDATION and always says nothing was sent", () => {
    expect(payerError("CONFLICT", "raw db text")).toBe("This link can't take a payment any more. Nothing has been sent.");
    expect(payerError("WEIRD", "stack trace")).not.toContain("stack");
    expect(payerError("RATE_LIMITED", "x")).toContain("Nothing has been sent.");
    expect(payerError("VALIDATION", "Amounts are in whole cents")).toBe("Amounts are in whole cents. Nothing has been sent.");
  });
});

describe("trustRows", () => {
  it("is the You're paying block: only what is true and shown", () => {
    expect(trustRows({ verifiedBank: true, memberSince: "2026-03", paymentsReceived: 142 })).toEqual([
      { label: "Name", value: "Verified with their bank" },
      { label: "On Settle since", value: "March 2026" },
      { label: "Payments received", value: "142" },
    ]);
  });
  it("leaves out what is hidden or not verified", () => {
    expect(trustRows({ verifiedBank: false, memberSince: "2026-03", paymentsReceived: null })).toEqual([{ label: "On Settle since", value: "March 2026" }]);
    expect(trustRows({ verifiedBank: true, memberSince: null, paymentsReceived: 0 })).toEqual([
      { label: "Name", value: "Verified with their bank" },
      { label: "Payments received", value: "0" },
    ]);
    expect(trustRows({ verifiedBank: false, memberSince: null, paymentsReceived: null })).toEqual([]);
  });
  it("says Identity verified for Tier 2 and above, after the name", () => {
    expect(trustRows({ verifiedBank: true, identityVerified: true, memberSince: "2026-03", paymentsReceived: null })).toEqual([
      { label: "Name", value: "Verified with their bank" },
      { label: "Identity", value: "Identity verified" },
      { label: "On Settle since", value: "March 2026" },
    ]);
    expect(trustRows({ verifiedBank: true, identityVerified: false, memberSince: null, paymentsReceived: null })).toEqual([{ label: "Name", value: "Verified with their bank" }]);
  });
});
