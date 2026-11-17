import type { Asset, Chain, Usd } from "@settle/contracts";
import { usd } from "@settle/contracts";

export interface TokenEntry {
  chain: Chain;
  asset: Asset;
  contract: string;
  decimals: number;
  enabled: boolean;
}

/** The only source of truth for which contracts count as money. Contracts are lowercase. */
export const TOKENS: ReadonlyArray<TokenEntry> = [
  { chain: "base", asset: "USDC", contract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", decimals: 6, enabled: true },
];

export function findToken(chain: Chain, contract: string): TokenEntry | undefined {
  const c = contract.toLowerCase();
  return TOKENS.find((t) => t.enabled && t.chain === chain && t.contract === c);
}

/** Exact scaling to micro-USD: floors toward zero above 6 decimals, multiplies below. */
export function toUsd(rawAmount: bigint, decimals: number): Usd {
  if (!Number.isInteger(decimals) || decimals < 0) throw new RangeError(`invalid decimals: ${decimals}`);
  if (decimals === 6) return usd(rawAmount);
  if (decimals > 6) return usd(rawAmount / 10n ** BigInt(decimals - 6));
  return usd(rawAmount * 10n ** BigInt(6 - decimals));
}
