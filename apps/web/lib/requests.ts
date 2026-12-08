/** The API's status for a request the person made. `closed` is the owner closing the link. */
export type RequestStatus = "waiting" | "paid" | "expired" | "closed";

export interface Who {
  username: string;
  displayName: string;
}

export interface SentRequest {
  id: string;
  slug: string | null;
  amount: string;
  display: string;
  note: string | null;
  expiresAt: string | null;
  status: RequestStatus;
  /** Null for a link anyone can pay. */
  requestedFrom: Who | null;
  paidAt: string | null;
}

export interface ForYouRequest {
  id: string;
  from: Who;
  amount: string;
  display: string;
  note: string | null;
  expiresAt: string | null;
}

/** The status chip. A closed request shows like an expired one: nobody can pay it now. */
export function requestChip(status: RequestStatus): "Waiting" | "Paid" | "Expired" {
  if (status === "waiting") return "Waiting";
  if (status === "paid") return "Paid";
  return "Expired";
}

/** Who a sent request was for: the person, or "Anyone" for a link. */
export const requestWho = (who: Who | null): string => who?.displayName ?? "Anyone";

/** When a link made now stops working, or nothing for "No limit". */
export function expiresAtFor(days: number, now: number = Date.now()): string | undefined {
  return days > 0 ? new Date(now + days * 86_400_000).toISOString() : undefined;
}

/** Micro-units as the amount a person would type: "25", "25.50". Whole cents; BigInt only. */
export function microsToInput(micros: string): string {
  const cents = BigInt(micros) / 10_000n;
  const whole = cents / 100n;
  const frac = cents % 100n;
  return frac === 0n ? whole.toString() : `${whole}.${frac.toString().padStart(2, "0")}`;
}

/** Pay a request from "For you": Send, with the person, the amount, the note and the request filled in. */
export function forYouPayHref(r: Pick<ForYouRequest, "id" | "from" | "amount" | "note">): string {
  const q = new URLSearchParams();
  q.set("to", r.from.username);
  q.set("amount", microsToInput(r.amount));
  if (r.note) q.set("note", r.note);
  q.set("request", r.id);
  return `/send?${q.toString().replace(/\+/g, "%20")}`;
}
