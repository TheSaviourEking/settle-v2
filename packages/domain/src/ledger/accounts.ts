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
