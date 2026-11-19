export type Usd = bigint & { readonly __usd: unique symbol };
export type Ngn = bigint & { readonly __ngn: unique symbol };

export class MoneyParseError extends Error {
  constructor(input: string) {
    super(`Invalid USD amount: ${JSON.stringify(input)}`);
    this.name = "MoneyParseError";
  }
}

const MICROS = 1_000_000n;

export const usd = (micros: bigint): Usd => micros as Usd;
export const USD_ZERO: Usd = usd(0n);
export const ngn = (kobo: bigint): Ngn => kobo as Ngn;
export const addUsd = (a: Usd, b: Usd): Usd => usd(a + b);
export const subUsd = (a: Usd, b: Usd): Usd => usd(a - b);

export function parseUsd(input: string): Usd {
  if (!/^\d+(\.\d{1,6})?$/.test(input)) throw new MoneyParseError(input);
  const [whole = "0", frac = ""] = input.split(".");
  return usd(BigInt(whole) * MICROS + BigInt(frac.padEnd(6, "0")));
}

function group(n: bigint): string {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function twoDecimals(whole: bigint, hundredths: bigint): string {
  return `${group(whole)}.${hundredths.toString().padStart(2, "0")}`;
}

/**
 * Formats micro-USD as "$1,234.50", truncating toward zero to whole cents: a shown amount never
 * exceeds what the ledger holds ($1.005 shows as "$1.00", a 5,000-micro dust credit as "$0.00").
 */
export function formatUsd(v: Usd): string {
  const negative = v < 0n;
  const abs = negative ? -v : v;
  const cents = abs / 10_000n;
  const text = `$${twoDecimals(cents / 100n, cents % 100n)}`;
  return negative && cents > 0n ? `-${text}` : text;
}

/** Formats kobo as "₦1,234.50". */
export function formatNgn(v: Ngn): string {
  const negative = v < 0n;
  const abs = negative ? -v : v;
  const text = `₦${twoDecimals(abs / 100n, abs % 100n)}`;
  return negative ? `-${text}` : text;
}
