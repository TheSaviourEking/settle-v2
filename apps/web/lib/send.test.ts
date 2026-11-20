import { describe, expect, it } from "vitest";
import { firstName, normalizeUsername, remainingMicros, sendErrorMessage, sentLine, sendStatusNote, totalMicros, whenRecent } from "./send";
import { usdText } from "./cashout";

describe("send amounts", () => {
  it("total and the remaining limit format to whole cents", () => {
    expect(usdText(totalMicros("50000000", "100000"))).toBe("$50.10");
    expect(usdText(totalMicros("1250000", "100000"))).toBe("$1.35");
    expect(usdText(remainingMicros("200000000", "50100000"))).toBe("$149.90");
    expect(usdText(remainingMicros("200000000", "250000000"))).toBe("$0.00");
  });
});

describe("send words", () => {
  it("first name and username input", () => {
    expect(firstName("Tunde Bakare")).toBe("Tunde");
    expect(firstName("  ")).toBe("them");
    expect(normalizeUsername("  @Tunde ")).toBe("tunde");
  });
  it("names where the money is", () => {
    expect(sendStatusNote("checking", "50100000")).toBe("We're confirming this send. Your money is held until we know, and nothing is lost.");
    expect(sendStatusNote("back_in_balance", "50100000")).toBe("This send didn't go through. $50.10 is back in your balance.");
    expect(sendStatusNote("on_its_way", "50100000")).toBeUndefined();
  });
  it("activity rows: a failed send is not a deduction", () => {
    expect(sentLine("Sent to Tunde", "arrived")).toEqual({ who: "Sent to Tunde", sign: "−", chip: "Arrived" });
    expect(sentLine("Sent to Tunde", "back_in_balance").sign).toBe("");
  });
  it("send refusals use send words, not cash-out words", () => {
    expect(sendErrorMessage("RECIPIENT_NOT_FOUND", undefined, "x")).toBe("No one on Settle has that username.");
    expect(sendErrorMessage("LIMIT_EXCEEDED", { remainingUsd: "149900000" }, "x")).toBe("That's more than you can send today. You have $149.90 left.");
    expect(sendErrorMessage("SENDS_PAUSED", undefined, "x")).toBe("Sending is paused right now. Your dollars are safe.");
    expect(sendErrorMessage("OTHER", undefined, "fallback")).toBe("fallback");
  });
  it("recent dates", () => {
    const now = new Date(2026, 10, 20, 12);
    expect(whenRecent(new Date(2026, 10, 20, 9).toISOString(), now)).toBe("Today");
    expect(whenRecent(new Date(2026, 10, 9, 9).toISOString(), now)).toMatch(/9/);
  });
});
