import type { Asset } from "@settle/contracts";

export type AccountKind =
  | "user_available"
  | "user_reserved"
  | "holder"
  | "settle_fees"
  | "settle_network_costs"
  | "settle_asset_conversion"
  | "external";

export type NormalSide = "debit" | "credit";

export const normalSide = (kind: AccountKind): NormalSide =>
  kind === "holder" || kind === "settle_network_costs" ? "debit" : "credit";

export const userAvailable = (userId: string): string => `user:${userId}:available`;
export const userReserved = (userId: string): string => `user:${userId}:reserved`;
export const holder = (provider: string, providerAccountId: string, asset: Asset): string =>
  `holder:${provider}:${providerAccountId}:${asset}`;
export const settleFees = (): string => "settle:fees";
