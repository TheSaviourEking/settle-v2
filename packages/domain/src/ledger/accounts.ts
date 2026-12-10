import type { AccountKind, Asset, NormalSide } from "@settle/contracts";

export type { AccountKind, NormalSide } from "@settle/contracts";

export const normalSide = (kind: AccountKind): NormalSide =>
  kind === "holder" || kind === "settle_network_costs" || kind === "settle_fee_wallet" || kind === "settle_losses" ? "debit" : "credit";

/** Throws if a key segment is empty or contains the ":" separator (keeps keys unambiguous). */
export function assertSegment(name: string, value: string): string {
  if (value === "" || value.includes(":")) {
    throw new RangeError(`Invalid ${name}: must be non-empty and contain no ":"`);
  }
  return value;
}

export const userAvailable = (userId: string): string => `user:${assertSegment("userId", userId)}:available`;
export const userReserved = (userId: string): string => `user:${assertSegment("userId", userId)}:reserved`;
export const holder = (provider: string, providerAccountId: string, asset: Asset): string =>
  `holder:${assertSegment("provider", provider)}:${assertSegment("providerAccountId", providerAccountId)}:${asset}`;
export const settleFees = (): string => "settle:fees";
export const settleFeeWallet = (): string => "settle:fee_wallet";
export const settleNetworkCosts = (): string => "settle:network_costs";
export const settleSuspense = (): string => "settle:suspense";
export const settleLosses = (): string => "settle:losses";
export const externalFeeSweeps = (): string => "external:fee_sweeps";
