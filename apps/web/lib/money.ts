import type { AmountProps } from "@settle/ui";

/** An API amount (a bigint micro-unit string) as the value `<Amount>` takes. Never goes through Number. */
export function toUsd(micros: string): AmountProps["value"] {
  return BigInt(micros) as AmountProps["value"];
}

/**
 * "400", "400.5" or "1,250.25" dollars to the API's micro-unit string, or undefined when it is not an
 * amount. Whole strings and BigInt only: a float never holds money.
 */
export function dollarsToMicros(input: string): string | undefined {
  const t = input.trim().replace(/^\$/, "").replace(/,/g, "");
  if (!/^\d{1,15}(\.\d{1,6})?$/.test(t)) return undefined;
  const [whole = "0", frac = ""] = t.split(".");
  return (BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0"))).toString();
}
