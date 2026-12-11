import { describe, expect, it } from "vitest";
import { age, configText, nowLabel, signedUsd, usd, usdParts, watDate, watDateTime, watTime } from "./format";

describe("console formats", () => {
  it("format renders micro-USD as $1,648.50 and negative as −$12.40", () => {
    expect(usd("1648500000")).toBe("$1,648.50");
    expect(usd("-12400000")).toBe("−$12.40");
    expect(usd("0")).toBe("$0.00");
    expect(usdParts("-1284112400000")).toEqual({ neg: true, int: "1,284,112", dec: "40" });
  });

  it("signs a movement the way the activity table shows it", () => {
    expect(signedUsd("50000000")).toBe("+$50.00");
    expect(signedUsd("-50000000")).toBe("−$50.00");
  });

  it("shows times in WAT, Lagos", () => {
    // 13:32 UTC is 14:32 in Lagos (UTC+1, no daylight saving).
    const at = "2026-11-16T13:32:05.000Z";
    expect(watTime(at)).toBe("14:32");
    expect(watDateTime(at)).toBe("16 Nov, 14:32");
    expect(watDate("2025-03-12T09:00:00.000Z")).toBe("12 Mar 2025");
    expect(nowLabel(new Date(at))).toBe("Mon 16 Nov, 14:32 WAT");
    // Just before midnight UTC is already the next day in Lagos.
    expect(watDate("2025-03-12T23:30:00.000Z")).toBe("13 Mar 2025");
  });

  it("says how long ago, as the drawing does", () => {
    const now = new Date("2026-11-16T13:32:00.000Z");
    expect(age("2026-11-16T12:52:00.000Z", now)).toBe("40 min");
    expect(age("2026-11-16T11:30:00.000Z", now)).toBe("2 h 02 min");
    expect(age("2026-11-15T11:30:00.000Z", now)).toBe("1 d 2 h");
    expect(age("2026-11-16T13:31:50.000Z", now)).toBe("under a minute");
  });

  it("renders config values in their units", () => {
    expect(configText("bps", "80")).toBe("0.80%");
    expect(configText("usd", "2000")).toBe("$2,000.00");
    expect(configText("usd", "0.5")).toBe("$0.50");
    expect(configText("seconds", "86400")).toBe("86,400 s");
  });
});
