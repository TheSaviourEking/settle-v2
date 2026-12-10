import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { usd } from "@settle/contracts";
import { opensCase, reconRunLabel, reconSeverity, walletVariance } from "./variance.js";

describe("walletVariance", () => {
  it("is none when the ledger matches the chain", () => {
    expect(walletVariance({ ledger: usd(100n), chain: usd(100n), inFlightMax: usd(0n) })).toEqual({ direction: "none", amount: 0n });
  });

  it("is none when the gap is within the in-flight allowance", () => {
    expect(walletVariance({ ledger: usd(100n), chain: usd(40n), inFlightMax: usd(60n) })).toEqual({ direction: "none", amount: 0n });
  });

  it("is shortfall beyond the in-flight allowance", () => {
    expect(walletVariance({ ledger: usd(100n), chain: usd(30n), inFlightMax: usd(60n) })).toEqual({ direction: "shortfall", amount: 10n });
  });

  it("is surplus when the chain holds more than the ledger", () => {
    expect(walletVariance({ ledger: usd(100n), chain: usd(130n), inFlightMax: usd(60n) })).toEqual({ direction: "surplus", amount: 30n });
  });

  it("never reports a negative amount", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        (l, c, f) => {
          const v = walletVariance({ ledger: usd(l), chain: usd(c), inFlightMax: usd(f) });
          expect(v.amount).toBeGreaterThanOrEqual(0n);
          if (v.direction === "none") expect(v.amount).toBe(0n);
        },
      ),
    );
  });
});

describe("reconSeverity", () => {
  const T = usd(1_000_000n);

  it("wallet_shortfall is critical at the threshold and info below it", () => {
    expect(reconSeverity("wallet_shortfall", usd(1_000_000n), T)).toBe("critical");
    expect(reconSeverity("wallet_shortfall", usd(999_999n), T)).toBe("info");
  });

  it("wallet_surplus is warn at or above the threshold", () => {
    expect(reconSeverity("wallet_surplus", usd(5_000_000n), T)).toBe("warn");
    expect(reconSeverity("wallet_surplus", usd(999_999n), T)).toBe("info");
  });

  it("negative_balance, reserve_mismatch and payout_mismatch are always critical", () => {
    expect(reconSeverity("negative_balance", usd(1n), T)).toBe("critical");
    expect(reconSeverity("reserve_mismatch", usd(1n), T)).toBe("critical");
    expect(reconSeverity("payout_mismatch", usd(1n), T)).toBe("critical");
  });

  it("unsupported_asset is always warn", () => {
    expect(reconSeverity("unsupported_asset", usd(1n), T)).toBe("warn");
  });

  it("other kinds are info below the threshold and warn from it", () => {
    for (const kind of ["fee_wallet", "stuck_payout", "stuck_transfer"] as const) {
      expect(reconSeverity(kind, usd(999_999n), T)).toBe("info");
      expect(reconSeverity(kind, usd(1_000_000n), T)).toBe("warn");
    }
  });
});

describe("opensCase", () => {
  it("never opens on a none reading", () => {
    expect(opensCase(null, { direction: "none" })).toBe(false);
    expect(opensCase({ direction: "none" }, { direction: "none" })).toBe(false);
  });

  it("does not open on the first reading", () => {
    expect(opensCase(null, { direction: "shortfall" })).toBe(false);
  });

  it("does not open when the direction changes", () => {
    expect(opensCase({ direction: "surplus" }, { direction: "shortfall" })).toBe(false);
  });

  it("opens when the same non-none direction repeats", () => {
    expect(opensCase({ direction: "shortfall" }, { direction: "shortfall" })).toBe(true);
    expect(opensCase({ direction: "surplus" }, { direction: "surplus" })).toBe(true);
  });
});

describe("reconRunLabel", () => {
  it("formats the Lagos (WAT, UTC+1) wall-clock time", () => {
    expect(reconRunLabel(new Date("2026-11-16T13:30:00Z"))).toBe("REC-1116-1430");
  });

  it("rolls the date over across midnight Lagos time", () => {
    expect(reconRunLabel(new Date("2026-12-31T23:15:00Z"))).toBe("REC-0101-0015");
  });
});
