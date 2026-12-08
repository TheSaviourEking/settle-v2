import { describe, expect, it } from "vitest";
import { moneyOutBlock, moneyOutStatus } from "./moneyOut.js";

const now = new Date("2026-12-08T12:00:00Z");
const t0 = new Date("2026-12-01T00:00:00Z");
const earlier = new Date("2026-12-08T11:00:00Z");
const later = new Date("2026-12-09T12:00:00Z");

describe("moneyOutBlock", () => {
  it("a freeze wins over a lock", () => {
    expect(moneyOutBlock({ frozenAt: t0, moneyOutLockedUntil: later }, now)).toEqual({ code: "ACCOUNT_FROZEN" });
    expect(moneyOutBlock({ frozenAt: t0, moneyOutLockedUntil: null }, now)).toEqual({ code: "ACCOUNT_FROZEN" });
  });
  it("a lock blocks until its instant, then lets money go", () => {
    expect(moneyOutBlock({ frozenAt: null, moneyOutLockedUntil: later }, now)).toEqual({ code: "MONEY_OUT_LOCKED", unlockAt: later });
    expect(moneyOutBlock({ frozenAt: null, moneyOutLockedUntil: earlier }, now)).toBeNull();
    expect(moneyOutBlock({ frozenAt: null, moneyOutLockedUntil: now }, now)).toBeNull();
  });
  it("nothing set means no block", () => {
    expect(moneyOutBlock({ frozenAt: null, moneyOutLockedUntil: null }, now)).toBeNull();
  });
  it("fails closed on an invalid time", () => {
    const bad = new Date("not a date");
    expect(moneyOutBlock({ frozenAt: null, moneyOutLockedUntil: later }, bad)).toEqual({ code: "MONEY_OUT_LOCKED", unlockAt: later });
    expect(moneyOutBlock({ frozenAt: null, moneyOutLockedUntil: null }, bad)).toEqual({ code: "MONEY_OUT_LOCKED", unlockAt: null });
    expect(moneyOutBlock({ frozenAt: t0, moneyOutLockedUntil: bad }, bad)).toEqual({ code: "ACCOUNT_FROZEN" });
  });
  it("an invalid lock time refuses with MONEY_OUT_LOCKED and no time", () => {
    const bad = new Date("not a date");
    expect(moneyOutBlock({ frozenAt: null, moneyOutLockedUntil: bad }, now)).toEqual({ code: "MONEY_OUT_LOCKED", unlockAt: null });
    expect(moneyOutBlock({ frozenAt: null, moneyOutLockedUntil: bad }, bad)).toEqual({ code: "MONEY_OUT_LOCKED", unlockAt: null });
  });
});

describe("moneyOutStatus", () => {
  it("shows what the block decides", () => {
    const bad = new Date("not a date");
    expect(moneyOutStatus({ frozenAt: null, moneyOutLockedUntil: null }, now)).toEqual({ frozen: false, locked: false, lockedUntil: null });
    expect(moneyOutStatus({ frozenAt: null, moneyOutLockedUntil: earlier }, now)).toEqual({ frozen: false, locked: false, lockedUntil: null });
    expect(moneyOutStatus({ frozenAt: null, moneyOutLockedUntil: later }, now)).toEqual({ frozen: false, locked: true, lockedUntil: later });
    expect(moneyOutStatus({ frozenAt: null, moneyOutLockedUntil: bad }, now)).toEqual({ frozen: false, locked: true, lockedUntil: null });
    expect(moneyOutStatus({ frozenAt: t0, moneyOutLockedUntil: later }, now)).toEqual({ frozen: true, locked: false, lockedUntil: null });
  });
});
