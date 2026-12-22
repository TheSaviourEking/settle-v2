import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import { SEND } from "./copy";
import { cryptoErrorMessage } from "./crypto";
import {
  nameText,
  moneyOutFailure,
  normalizeUsername,
  NOTE_MAX,
  remainingMicros,
  SEND_SETTLED,
  sendErrorMessage,
  sentLine,
  showsBalance,
  totalMicros,
  nextTransferPoll,
  transferPoll,
  transferWords,
  whenRecent,
} from "./send";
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
  it("the whole display name, and username input", () => {
    expect(nameText(" Tunde Bakare ")).toBe("Tunde Bakare");
    expect(nameText("  ")).toBe("them");
    expect(normalizeUsername("  @Tunde ")).toBe("tunde");
  });
  it("activity rows: a failed send is not a deduction", () => {
    expect(sentLine("Sent to Tunde", "arrived")).toEqual({ who: "Sent to Tunde", sign: "−", chip: "Arrived" });
    expect(sentLine("Sent to Tunde", "back_in_balance").sign).toBe("");
  });
  it("send refusals use send words, not cash-out words", () => {
    expect(sendErrorMessage("RECIPIENT_NOT_FOUND", undefined, "x")).toBe("No one on Settle has that username.");
    // A limit refusal keeps the API's words (getting paid is never paused by a limit); the verify line sits beside it.
    expect(sendErrorMessage("LIMIT_EXCEEDED", { remainingUsd: "149900000" }, "server words")).toBe("server words");
    expect(sendErrorMessage("ACCOUNT_FROZEN", undefined, "x")).toBe("Money can't leave your account while we check something. Your balance is safe, and getting paid still works.");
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
    expect(w.onItsWay).toBe("On its way to Tunde Bakare.");
    expect(w.arrived).toBe("Tunde Bakare has it now.");
    expect(w.checking).toBe("Your send to Tunde Bakare is being checked.");
    expect(w.back).toBe("Tunde Bakare wasn't sent anything, and the network cost came back too. Nothing is lost.");
    expect(w.to).toBe("@tunde");
    expect(w.sameMark).toBe("Tunde Bakare's receipt carries the same mark.");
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

describe("money-out failures say where the money is", () => {
  it("before confirm (quote, code): a refusal keeps its words; anything else says nothing was sent", () => {
    expect(moneyOutFailure(new ApiError("RECIPIENT_NOT_FOUND", "x", 404), "before")).toBe(SEND.noSuchUser);
    for (const e of [new ApiError("NETWORK", "We couldn't reach Settle.", 0), new ApiError("UNKNOWN", "boom", 500), new Error("boom"), "boom"]) {
      expect(moneyOutFailure(e, "before")).toBe(SEND.failedBeforeSend);
    }
  });
  it("at confirm: a refusal keeps its words; no answer says to check activity, never that nothing was sent", () => {
    expect(moneyOutFailure(new ApiError("INSUFFICIENT_BALANCE", "x", 422), "confirm")).toBe("That's more than your balance, with the network cost. Nothing was sent.");
    for (const e of [new ApiError("NETWORK", "We couldn't reach Settle.", 0), new ApiError("UNKNOWN", "boom", 502), new Error("boom")]) {
      expect(moneyOutFailure(e, "confirm")).toBe(SEND.confirmUnclear);
    }
  });
  it("a designed 503 refusal keeps its own words at quote, code and confirm, on Send and on the crypto screens", () => {
    const paused = () => new ApiError("SENDS_PAUSED", "Sending is paused right now. Your balance is unchanged.", 503);
    for (const words of [sendErrorMessage, cryptoErrorMessage]) {
      for (const phase of ["before", "confirm"] as const) {
        expect(moneyOutFailure(paused(), phase, words)).toBe("Sending is paused right now. Your dollars are safe.");
      }
    }
    const fee = new ApiError("FEE_UNAVAILABLE", "We couldn't get the network cost right now. Nothing was sent.", 503);
    expect(moneyOutFailure(fee, "before")).toBe("We couldn't get the network cost right now. Nothing was sent.");
    const screening = new ApiError("SCREENING_UNAVAILABLE", "We couldn't check this address right now.", 503);
    expect(moneyOutFailure(screening, "confirm", cryptoErrorMessage)).toBe("We couldn't check this address right now.");
  });
  it("only no answer is unclear: a network failure, an INTERNAL 500 or a 5xx without a code", () => {
    for (const e of [new ApiError("NETWORK", "x", 0), new ApiError("INTERNAL", "Something went wrong", 500), new ApiError("UNKNOWN", "x", 502)]) {
      expect(moneyOutFailure(e, "confirm")).toBe(SEND.confirmUnclear);
      expect(moneyOutFailure(e, "before")).toBe(SEND.failedBeforeSend);
    }
  });
  it("takes the crypto screens' own words for a refusal", () => {
    const words = (code: string) => `words for ${code}`;
    expect(moneyOutFailure(new ApiError("ADDRESS_COOLING_OFF", "x", 422), "confirm", words)).toBe("words for ADDRESS_COOLING_OFF");
  });
});

describe("polling a transfer", () => {
  it("polls fast while on its way and slowly while checking, and stops once it has settled", () => {
    expect(transferPoll("on_its_way")).toEqual({ everyMs: 2_000, giveUpMs: 5 * 60_000 });
    expect(transferPoll("checking")).toEqual({ everyMs: 15_000, giveUpMs: 30 * 60_000 });
    expect(transferPoll("arrived")).toBeNull();
    expect(transferPoll("back_in_balance")).toBeNull();
  });
  it("a failed fetch keeps the current plan: one error while checking never falls back to the 5-minute give-up", () => {
    const checking = transferPoll("checking");
    expect(nextTransferPoll(checking, undefined)).toEqual({ everyMs: 15_000, giveUpMs: 30 * 60_000 });
    expect(nextTransferPoll(checking, "arrived")).toBeNull();
    expect(nextTransferPoll(transferPoll("on_its_way"), "checking")).toEqual({ everyMs: 15_000, giveUpMs: 30 * 60_000 });
  });
  it("shows the balance left once the money has moved or is held", () => {
    expect(SEND_SETTLED).toEqual(["arrived", "back_in_balance"]);
    expect(showsBalance("on_its_way")).toBe(false);
    for (const s of ["arrived", "back_in_balance", "checking"] as const) expect(showsBalance(s)).toBe(true);
  });
});

describe("note length", () => {
  it("is the server's 80 characters", () => {
    expect(NOTE_MAX).toBe(80);
  });
});
