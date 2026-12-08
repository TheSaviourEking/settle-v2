import type { Logger } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { logHeld } from "./held.js";

function capturing(): { log: Logger; lines: Array<{ level: string; event: string; fields: unknown }> } {
  const lines: Array<{ level: string; event: string; fields: unknown }> = [];
  const log: Logger = {
    info: (event, fields) => void lines.push({ level: "info", event, fields }),
    warn: (event, fields) => void lines.push({ level: "warn", event, fields }),
    error: (event, fields) => void lines.push({ level: "error", event, fields }),
    child: () => log,
  };
  return { log, lines };
}

describe("logHeld (D9)", () => {
  it("warns the first time a job is held, then logs info; per job and per event", () => {
    const { log, lines } = capturing();
    logHeld(log, "payout.fund_held", "p1", { payoutId: "p1", block: "ACCOUNT_FROZEN" });
    logHeld(log, "payout.fund_held", "p1", { payoutId: "p1", block: "MONEY_OUT_LOCKED" });
    logHeld(log, "payout.fund_held", "p2", { payoutId: "p2", block: "ACCOUNT_FROZEN" });
    logHeld(log, "payout.initiate_held", "p1", { payoutId: "p1", block: "ACCOUNT_FROZEN" });
    expect(lines).toEqual([
      { level: "warn", event: "payout.fund_held_first", fields: { payoutId: "p1", block: "ACCOUNT_FROZEN" } },
      { level: "info", event: "payout.fund_held", fields: { payoutId: "p1", block: "MONEY_OUT_LOCKED" } },
      { level: "warn", event: "payout.fund_held_first", fields: { payoutId: "p2", block: "ACCOUNT_FROZEN" } },
      { level: "warn", event: "payout.initiate_held_first", fields: { payoutId: "p1", block: "ACCOUNT_FROZEN" } },
    ]);
  });
});
