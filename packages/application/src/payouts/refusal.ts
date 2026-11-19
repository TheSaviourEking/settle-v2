import type { Outcome } from "@settle/contracts";

/** A rejection that also carries structured facts the client may show (a remaining limit, an unlock time). Still an `Outcome`. */
export type DetailedRejection = Extract<Outcome<never>, { kind: "rejected" }> & { detail?: Record<string, string> };

export function refuse<T = never>(code: string, message: string, detail?: Record<string, string>): Outcome<T> {
  const r: DetailedRejection = { kind: "rejected", code, message, ...(detail ? { detail } : {}) };
  return r;
}

/** The structured facts of a rejection made with `refuse`, if any. */
export const detailOf = (o: Outcome<unknown>): Record<string, string> | undefined =>
  o.kind === "rejected" ? (o as DetailedRejection).detail : undefined;
