import type { IdKind } from "@settle/ports";

/**
 * The national ID names of the market Settle serves (Nigeria only, so far). Copy takes them from here and never
 * spells them out itself, so another market changes one table.
 */
export const ID_NAMES: Readonly<Record<IdKind, string>> = { bvn: "BVN", nin: "NIN" };

/** Either Tier 2 ID, as copy names the choice ("Verify your BVN or NIN"). */
export const ID_NAMES_JOINED = `${ID_NAMES.bvn} or ${ID_NAMES.nin}`;

/** What a Tier 3 check verifies, as copy names it. */
export const DOCUMENT_NAME = "ID document";
