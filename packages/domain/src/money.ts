import { ngn, usd, type Ngn, type Usd } from "@settle/contracts";

const DECIMAL = /^(\d+)(?:\.(\d+))?$/;

/** USD micro-units times an NGN-per-USD decimal rate, as kobo, rounded half-up. Throws RangeError on a non-decimal rate. */
export function mulUsdRate(amount: Usd, rate: string): Ngn {
  const m = DECIMAL.exec(rate);
  if (!m) throw new RangeError("Rate must be a plain non-negative decimal string");
  const frac = m[2] ?? "";
  const scaled = BigInt(`${m[1]}${frac}`); // rate * 10^frac.length
  // kobo = micro * rate * 100 / 10^6 = micro * scaled / (10^frac.length * 10^4)
  const den = 10n ** BigInt(frac.length) * 10_000n;
  return ngn((amount * scaled + den / 2n) / den);
}

/** Fee on an amount in basis points, floored to the micro-unit. */
export function feeFromBps(amount: Usd, bps: number): Usd {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new RangeError("bps must be an integer in [0, 10000]");
  return usd((amount * BigInt(bps)) / 10_000n);
}

/** NGN per USD actually received, two decimals, half-up. */
export function effectiveRate(ngnNet: Ngn, netUsd: Usd): string {
  if (netUsd <= 0n) throw new RangeError("netUsd must be positive");
  // rate = (kobo/100) / (micro/10^6) = kobo*10^4/micro; hundredths = kobo*10^6/micro
  const hundredths = (ngnNet * 1_000_000n * 2n + netUsd) / (netUsd * 2n);
  return `${hundredths / 100n}.${(hundredths % 100n).toString().padStart(2, "0")}`;
}
