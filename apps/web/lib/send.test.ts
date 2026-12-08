import { describe, expect, it } from "vitest";
import { firstName, normalizeUsername, remainingMicros, sendErrorMessage, sentLine, totalMicros, transferWords, whenRecent } from "./send";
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

describe("transferWords", () => {
  const send = { kind: "send" as const, serial: "STL-AAAA-0001", recipient: { username: "tunde", displayName: "Tunde Bakare" } };
  const out = { kind: "withdraw" as const, serial: "STL-AAAA-0002", recipient: { address: "0x12…ab34", label: "Savings" } };
  it("a send names the person", () => {
    const w = transferWords(send);
    expect(w.onItsWay).toBe("On its way to Tunde.");
    expect(w.arrived).toBe("Tunde has it now.");
    expect(w.checking).toBe("Your send to Tunde Bakare is being checked.");
    expect(w.back).toBe("Tunde wasn't sent anything, and the network cost came back too. Nothing is lost.");
    expect(w.to).toBe("@tunde");
    expect(w.sameMark).toBe("Tunde's receipt carries the same mark.");
    expect(w.retry).toBe("/send?to=tunde");
  });
  it("a withdrawal names the saved address, never with crypto words or the 0x", () => {
    const w = transferWords(out);
    expect(w.onItsWay).toBe("On its way to Savings.");
    expect(w.arrived).toBe("Savings has it now.");
    expect(w.checking).toBe("Your send to Savings is being checked.");
    expect(w.back).toBe("Nothing reached Savings, and the network cost came back too. Nothing is lost.");
    expect(w.to).toBe("Savings ···ab34");
    expect(w.sameMark).toBeUndefined();
    expect(w.retry).toBe("/settings/crypto");
    for (const v of Object.values(w)) expect(String(v)).not.toMatch(/USDC|wallet|\bBase\b|0x/i);
  });
  it("an unnamed address is the saved address with its last four", () => {
    const w = transferWords({ ...out, recipient: { address: "0x12…ab34", label: null } });
    expect(w.onItsWay).toBe("On its way to your saved address ···ab34.");
    expect(w.arrived).toBe("Your saved address ···ab34 has it now.");
    expect(w.to).toBe("Saved address ···ab34");
  });
});
