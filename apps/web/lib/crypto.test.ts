import { describe, expect, it } from "vitest";
import { addedLine, cryptoErrorMessage, cryptoRefusal, maskAddress, readyLabel } from "./crypto";

describe("maskAddress", () => {
  it("shows the first four and last four characters", () => {
    expect(maskAddress("0x1234567890abcdef1234567890abcdef12345678")).toBe("0x12…5678");
    expect(maskAddress("0x12…ab34")).toBe("0x12…ab34");
  });
});

describe("readyLabel", () => {
  it("is Ready once cooling off has ended, else says from when", () => {
    expect(readyLabel({ coolingOff: false, usableFrom: "2026-11-20T10:00:00Z" })).toBe("Ready");
    expect(readyLabel({ coolingOff: true, usableFrom: "2026-11-21T10:04:00Z" })).toMatch(/^Ready from \d{1,2} [A-Z][a-z]{2}, \d{2}:\d{2}$/);
  });
});

describe("addedLine", () => {
  it("says when the address can receive money", () => {
    expect(addedLine("2026-11-21T10:04:00Z")).toMatch(/^Added\. It can receive money from \d{1,2} [A-Z][a-z]{2}, \d{2}:\d{2}\.$/);
  });
});

describe("cryptoRefusal", () => {
  it("at add time keeps the brief's lines and adds that nothing was saved", () => {
    expect(cryptoRefusal("ADDRESS_BLOCKED", "add")).toEqual({ title: "We can't send to this address.", body: "Nothing was saved." });
    expect(cryptoRefusal("SCREENING_UNAVAILABLE", "add")).toEqual({
      title: "We couldn't check this address right now.",
      body: "Nothing was sent. Try again later. Nothing was saved.",
    });
    expect(cryptoRefusal("ADDRESS_IS_SETTLE_USER", "add")).toEqual({
      title: "That address belongs to someone on Settle.",
      body: "Send to their username instead. Nothing was saved.",
    });
  });
  it("at confirm says nothing was sent and the dollars are in the balance", () => {
    expect(cryptoRefusal("ADDRESS_BLOCKED", "confirm")).toEqual({
      title: "We can't send to this address.",
      body: "Nothing was sent, and your dollars are still in your balance.",
    });
    expect(cryptoRefusal("SCREENING_UNAVAILABLE", "confirm")).toEqual({
      title: "We couldn't check this address right now.",
      body: "Nothing was sent. Try again later. Your dollars are still in your balance.",
    });
  });
  it("is undefined for any other code", () => {
    expect(cryptoRefusal("CODE_INVALID", "add")).toBeUndefined();
  });
});

describe("cryptoErrorMessage", () => {
  it("a frozen account says where the money is; a limit refusal keeps the API's words", () => {
    expect(cryptoErrorMessage("ACCOUNT_FROZEN", undefined, "x")).toBe("Money can't leave your account while we check something. Your balance is safe, and getting paid still works.");
    expect(cryptoErrorMessage("LIMIT_EXCEEDED", { remainingUsd: "1000000", verifyTier: "2", verifyDailyUsd: "2000000000" }, "server words")).toBe("server words");
  });
});
