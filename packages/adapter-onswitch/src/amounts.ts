import { ngn, usd, type Ngn, type Usd } from "@settle/contracts";

/** Micro-USD as the shortest exact decimal string: 50_000_000n is "50", 12_500_000n is "12.5". */
export function usdToDecimal(v: Usd): string {
  if (v < 0n) throw new RangeError("usdToDecimal: negative amount");
  const whole = v / 1_000_000n;
  const frac = (v % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function parseScaled(text: string, scale: number): bigint | undefined {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) return undefined;
  const frac = m[2] ?? "";
  // A digit beyond the scale must be zero, otherwise the value is not exactly representable.
  if (frac.length > scale && /[^0]/.test(frac.slice(scale))) return undefined;
  return BigInt(m[1] as string) * 10n ** BigInt(scale) + BigInt(frac.slice(0, scale).padEnd(scale, "0") || "0");
}

/** Exact parse of a provider decimal (JSON number source text or string). `undefined` if it is not exact. */
export const parseProviderUsd = (text: string): Usd | undefined => {
  const v = parseScaled(text, 6);
  return v === undefined ? undefined : usd(v);
};
export const parseProviderNgn = (text: string): Ngn | undefined => {
  const v = parseScaled(text, 2);
  return v === undefined ? undefined : ngn(v);
};
