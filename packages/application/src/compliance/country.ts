import type { IdKind } from "@settle/ports";

/**
 * The national ID names of the market Settle serves (Nigeria only, so far). Copy takes them from here and never
 * spells them out itself, so another market changes one table.
 */
export const ID_NAMES: Readonly<Record<IdKind, string>> = { bvn: "BVN", nin: "NIN" };

/** The Tier 2 IDs as copy names them ("Verify your NIN and BVN"): both, or the NIN alone with `tier2RequiresBvn` off. */
export const tier2IdsPhrase = (requiresBvn: boolean): string => (requiresBvn ? `${ID_NAMES.nin} and ${ID_NAMES.bvn}` : ID_NAMES.nin);

/** Some IDs by name, in the order given: "NIN", "NIN and BVN". */
export const idNamesOf = (kinds: readonly IdKind[]): string => kinds.map((k) => ID_NAMES[k]).join(" and ");

/** What a Tier 3 check verifies, as copy names it. */
export const DOCUMENT_NAME = "ID document";

/** What each tier asks for, as Settings > Limits names it. */
export const tierLabels = (requiresBvn: boolean): Readonly<Record<1 | 2 | 3, string>> => ({ 1: "Bank name verified", 2: tier2IdsPhrase(requiresBvn), 3: DOCUMENT_NAME });
