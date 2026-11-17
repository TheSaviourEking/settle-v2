export type Chain = "base" | "ethereum" | "bsc" | "solana";
export type Asset = "USDC" | "USDT";
export type ChainAddress = { chain: Chain; address: string };

export function normalizeAddress(chain: Chain, address: string): string {
  return chain === "solana" ? address : address.toLowerCase();
}
