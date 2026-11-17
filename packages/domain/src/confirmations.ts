import type { Chain } from "@settle/contracts";

/** Confirmations a transfer needs before it is credited. Also the poller's rescan overlap. */
export const REQUIRED_CONFIRMATIONS: Readonly<Record<Chain, number>> = Object.freeze({
  base: 12,
  ethereum: 12,
  bsc: 15,
  solana: 32,
});
