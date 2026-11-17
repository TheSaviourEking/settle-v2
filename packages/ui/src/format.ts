import { formatUsd, type Usd } from "@settle/contracts";

export interface AmountParts {
  sign: "" | "-";
  /** Whole dollars with grouping commas, e.g. "1,648". */
  int: string;
  /** Two-digit cents, e.g. "50". */
  dec: string;
}

/** Splits formatUsd output ("-$1,648.50") for display. Never goes through Number. */
export function amountParts(value: Usd): AmountParts {
  const text = formatUsd(value);
  const sign = text.startsWith("-") ? "-" : "";
  const body = text.slice(sign.length + 1);
  const dot = body.lastIndexOf(".");
  return { sign, int: body.slice(0, dot), dec: body.slice(dot + 1) };
}

/** The whole displayed string, e.g. "$1,648.50". */
export function amountText(value: Usd): string {
  return formatUsd(value);
}
