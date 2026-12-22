import { describe, expect, it } from "vitest";
import { arrivedLine, cashoutLine, feeLabel, holdClock, moneyOutBanner, ngnText, rateText, statusNote, unlockTime } from "./cashout";

describe("ngnText and rateText", () => {
  it("formats kobo and rates exactly, with grouping", () => {
    expect(ngnText("7027030")).toBe("₦70,270.30");
    expect(ngnText("56670")).toBe("₦566.70");
    expect(ngnText("5")).toBe("₦0.05");
    expect(ngnText("100000000000000000")).toBe("₦1,000,000,000,000,000.00");
    expect(rateText("1416.74")).toBe("1,416.74");
    expect(rateText("999")).toBe("999");
  });
  it("labels the fee from basis points", () => {
    expect(feeLabel(80)).toBe("Fee, 0.8%");
    expect(feeLabel(100)).toBe("Fee, 1%");
  });
});

describe("holdClock", () => {
  it("counts down in m:ss and stops at 0:00", () => {
    const at = "2026-11-19T10:01:00.000Z";
    expect(holdClock(at, Date.parse("2026-11-19T10:00:00.000Z"))).toBe("1:00");
    expect(holdClock(at, Date.parse("2026-11-19T10:00:17.400Z"))).toBe("0:43");
    expect(holdClock(at, Date.parse("2026-11-19T10:01:30.000Z"))).toBe("0:00");
  });
});

describe("unlockTime", () => {
  it("says today, tomorrow or the date", () => {
    const now = new Date(2026, 10, 19, 10, 0);
    expect(unlockTime(new Date(2026, 10, 19, 14, 32).toISOString(), now)).toMatch(/14:32 today$/);
    expect(unlockTime(new Date(2026, 10, 20, 14, 32).toISOString(), now)).toMatch(/14:32 tomorrow$/);
    expect(unlockTime(new Date(2026, 10, 25, 14, 32).toISOString(), now)).toMatch(/14:32 on .*25/);
  });
});

describe("status copy", () => {
  it("is the brief's words", () => {
    expect(arrivedLine("GTBank ···6789", 38)).toBe("Arrived in GTBank ···6789, in 38 seconds");
    expect(arrivedLine("GTBank ···6789", 1)).toBe("Arrived in GTBank ···6789, in 1 second");
    expect(statusNote("delayed", "50000000", "GTBank ···6789")).toBe("Waiting for the bank to confirm. If it can't go through, the $50.00 comes straight back to your balance.");
    expect(statusNote("coming_back", "50000000", "GTBank ···6789")).toBe("Your money is with our payout partner and coming back.");
    expect(statusNote("back_in_balance", "50000000", "GTBank ···6789")).toBe("Your cash out to GTBank ···6789 didn't go through. $50.00 is back in your balance.");
    expect(statusNote("on_its_way", "50000000", "GTBank ···6789")).toBeUndefined();
  });
});

describe("cashoutLine", () => {
  it("a cash-out in flight or done is a deduction", () => {
    for (const s of ["on_its_way", "delayed", "arrived", "checking", null] as const) expect(cashoutLine("Cash out to GTBank ···6789", s).sign).toBe("−");
  });
  it("a cash-out that is back in the balance is not, and says so", () => {
    expect(cashoutLine("Cash out to GTBank ···6789", "back_in_balance")).toEqual({ who: "Cash out to GTBank ···6789", sign: "", chip: "Back in your balance" });
  });
  it("one that is coming back still holds the money, so it keeps the minus", () => {
    expect(cashoutLine("Cash out to GTBank ···6789", "coming_back")).toEqual({ who: "Cash out to GTBank ···6789", sign: "\u2212", chip: "Coming back" });
  });
});

describe("moneyOutBanner", () => {
  const free = { frozen: false, locked: false, moneyOutLockedUntil: null };
  const none = { sends: false, payouts: false };
  const now = new Date(2026, 10, 19, 12, 0);

  it("is nothing when money can leave", () => {
    expect(moneyOutBanner(free, none, now)).toBeNull();
    expect(moneyOutBanner(free, undefined, now)).toBeNull();
  });
  it("a freeze turns off Cash out and Send, and says the balance is safe", () => {
    expect(moneyOutBanner({ ...free, frozen: true }, none, now)).toEqual({
      kind: "frozen",
      title: "Money can't leave your account while we check something.",
      body: "Your balance is safe. We'll message you. Getting paid works as normal.",
      note: "Cash out and Send are off while we check. Your link still works.",
      cashOut: false,
      send: false,
    });
  });
  it("a lock names its end", () => {
    const b = moneyOutBanner({ frozen: false, locked: true, moneyOutLockedUntil: new Date(2026, 10, 20, 14, 32).toISOString() }, none, now);
    expect(b).toMatchObject({ kind: "held", title: "Your money is safe.", cashOut: false, send: false });
    expect(b?.body).toMatch(/^Cash-outs and sends unlock at 14:32 tomorrow, a day after your sign-in details changed\.$/);
    expect(b?.note).toMatch(/^Cash out and Send open at 14:32 tomorrow\. Getting paid works as normal\.$/);
  });
  it("a lock with no valid end still shows the held banner", () => {
    expect(moneyOutBanner({ frozen: false, locked: true, moneyOutLockedUntil: null }, none, now)).toEqual({
      kind: "held",
      title: "Money can't leave your account right now.",
      body: "Your balance is safe.",
      note: "Cash out and Send are off for now. Getting paid works as normal.",
      cashOut: false,
      send: false,
    });
  });
  it("a time alone is not a lock: only locked and frozen decide", () => {
    expect(moneyOutBanner({ frozen: false, locked: false, moneyOutLockedUntil: new Date(2026, 10, 20, 14, 32).toISOString() }, none, now)).toBeNull();
  });
  it("pauses turn off only what they pause", () => {
    expect(moneyOutBanner(free, { sends: true, payouts: false }, now)).toMatchObject({
      kind: "paused",
      title: "Sending is paused right now. Your dollars are safe.",
      body: "Getting paid works as normal.",
      cashOut: true,
      send: false,
    });
    expect(moneyOutBanner(free, { sends: false, payouts: true }, now)).toMatchObject({ title: "Cash-outs are paused right now. Your dollars are safe.", cashOut: false, send: true });
    expect(moneyOutBanner(free, { sends: true, payouts: true }, now)).toMatchObject({
      title: "Sending and cash-outs are paused right now. Your dollars are safe.",
      cashOut: false,
      send: false,
    });
  });
  it("frozen wins over held, and held over paused", () => {
    const both = { sends: true, payouts: true };
    expect(moneyOutBanner({ frozen: true, locked: true, moneyOutLockedUntil: null }, both, now)?.kind).toBe("frozen");
    expect(moneyOutBanner({ frozen: false, locked: true, moneyOutLockedUntil: null }, both, now)?.kind).toBe("held");
  });
});
