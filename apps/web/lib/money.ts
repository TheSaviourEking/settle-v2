import { amountText, type AmountProps } from "@settle/ui";

/** An API amount (a bigint micro-unit string) as the value `<Amount>` takes. Never goes through Number. */
export function toUsd(micros: string): AmountProps["value"] {
  return BigInt(micros) as AmountProps["value"];
}

/**
 * A typed amount with its commas resolved, or undefined when they are ambiguous. A comma before 1-2
 * final digits is a decimal separator ("1,25" is 1.25); groups of exactly three digits are thousands
 * ("1,234" and "1,234.56"). Anything else with a comma ("1,2345", "1.234,56") is refused.
 */
function normalizeAmount(input: string): string | undefined {
  const t = input.trim().replace(/^\$/, "");
  if (!t.includes(",")) return t;
  if (/^\d{1,15},\d{1,2}$/.test(t)) return t.replace(",", ".");
  if (/^[1-9]\d{0,2}(,\d{3})+(\.\d+)?$/.test(t)) return t.replace(/,/g, "");
  return undefined;
}

/**
 * "400", "400.5", "1,250.25" or "1,25" dollars to the API's micro-unit string, or undefined when it is not an
 * amount. Whole strings and BigInt only: a float never holds money.
 */
export function dollarsToMicros(input: string): string | undefined {
  const t = normalizeAmount(input);
  if (t === undefined || !/^\d{1,15}(\.\d{1,6})?$/.test(t)) return undefined;
  const [whole = "0", frac = ""] = t.split(".");
  return (BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0"))).toString();
}

/**
 * Payer-facing amounts are whole cents. Like `dollarsToMicros`, but at most 2 decimals, so what the
 * payer types is exactly what the API accepts.
 */
export function centsToMicros(input: string): string | undefined {
  const t = normalizeAmount(input);
  return t !== undefined && /^\d{1,15}(\.\d{1,2})?$/.test(t) ? dollarsToMicros(t) : undefined;
}

/** The amount a payer sends, as shown: "400.00 USDC", built from the intent's micros and nothing else. */
export function sendLine(micros: string): string {
  return `${amountText(toUsd(micros)).replace("$", "")} USDC`;
}

/** The same amount for the clipboard: digits and a dot only, "1250.25". */
export function sendPlain(micros: string): string {
  return amountText(toUsd(micros)).replace(/[$,]/g, "");
}
