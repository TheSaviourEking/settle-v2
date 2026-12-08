import { OUTBOX_MAX_DEFER_MS } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { CONFLICT_DEFER_MS, heldDeferMs, PAUSED_DEFER_MS } from "./initiate.js";

const NOW = new Date("2026-11-16T10:00:00Z");
const HOUR = 3_600_000;

describe("heldDeferMs (D9)", () => {
  it("a lock with an end waits until it", () => {
    expect(heldDeferMs({ code: "MONEY_OUT_LOCKED", unlockAt: new Date(NOW.getTime() + 2 * HOUR) }, NOW)).toBe(2 * HOUR);
  });
  it("a lock 48 h out waits the outbox's longest defer, never longer", () => {
    expect(OUTBOX_MAX_DEFER_MS).toBe(24 * HOUR);
    expect(heldDeferMs({ code: "MONEY_OUT_LOCKED", unlockAt: new Date(NOW.getTime() + 48 * HOUR) }, NOW)).toBe(OUTBOX_MAX_DEFER_MS);
  });
  it("a lock ending now or past waits at least the conflict backoff", () => {
    expect(heldDeferMs({ code: "MONEY_OUT_LOCKED", unlockAt: NOW }, NOW)).toBe(CONFLICT_DEFER_MS);
    expect(heldDeferMs({ code: "MONEY_OUT_LOCKED", unlockAt: new Date(NOW.getTime() - HOUR) }, NOW)).toBe(CONFLICT_DEFER_MS);
  });
  it("a freeze, or a lock with no valid end, waits the paused backoff", () => {
    expect(heldDeferMs({ code: "ACCOUNT_FROZEN" }, NOW)).toBe(PAUSED_DEFER_MS);
    expect(heldDeferMs({ code: "MONEY_OUT_LOCKED", unlockAt: null }, NOW)).toBe(PAUSED_DEFER_MS);
    expect(heldDeferMs({ code: "MONEY_OUT_LOCKED", unlockAt: new Date(Number.NaN) }, NOW)).toBe(PAUSED_DEFER_MS);
  });
});
