const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "2026-03" as "March 2026". Anything else comes back empty, so a bad value never shows as nonsense. */
export function memberSince(value: string): string {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(value);
  return m ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : "";
}

export interface TrustRow {
  label: string;
  value: string;
}

/**
 * The "You're paying" block under a name: only what is true and shown. Hidden fields come back null from the
 * API and are left out, as is a name that is not verified.
 */
export function trustRows(p: { verifiedBank: boolean; identityVerified?: boolean; memberSince: string | null; paymentsReceived: number | null }): TrustRow[] {
  const since = p.memberSince === null ? "" : memberSince(p.memberSince);
  return [
    ...(p.verifiedBank ? [{ label: "Name", value: "Verified with their bank" }] : []),
    // Tier 2 and above. The API sends only this yes or no, never the tier.
    ...(p.identityVerified ? [{ label: "Identity", value: "Identity verified" }] : []),
    ...(since ? [{ label: "On Settle since", value: since }] : []),
    ...(p.paymentsReceived !== null ? [{ label: "Payments received", value: String(p.paymentsReceived) }] : []),
  ];
}

export const SERIAL = /^STL-[0-9A-HJKMNP-TV-Z]{4}-[0-9]{4}$/;

/** "16 Nov 2026, 12:04 UTC". UTC and a fixed locale, so the server and a later reader see the same words. */
export function receiptDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const date = d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" });
  return `${date}, ${time} UTC`;
}

/** A `?note=` the form may start with: 1-80 characters, no control or invisible characters. Anything else is dropped. */
export function prefillNote(value: string | string[] | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = value.trim();
  return t.length >= 1 && t.length <= 80 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(t) ? t : undefined;
}

export type LinkState = "open" | "paid" | "closed" | "expired";

/** What a payer is told about a link. An open link past its expiry is expired. */
export function linkState(link: { status: "open" | "paid" | "closed"; expiresAt: string | null }, now: number): LinkState {
  if (link.status !== "open") return link.status;
  return link.expiresAt !== null && new Date(link.expiresAt).getTime() <= now ? "expired" : "open";
}

/** What a username in the path may look like, checked before anything is fetched. */
export const USERNAME_PATH = /^[a-z][a-z0-9_]{2,19}$/i;
/** The link slug alphabet and length (see the API's slug generator). */
export const SLUG_PATH = /^[abcdefghjkmnpqrstuvwxyz23456789]{8}$/;

/**
 * What a payer is told when starting a payment fails. Fixed calm copy per code, each saying that nothing
 * was sent. Only VALIDATION passes the server's words through, because the application writes those.
 */
export function payerError(code: string, message: string): string {
  const calm: Record<string, string> = {
    CONFLICT: "This link can't take a payment any more.",
    NOT_FOUND: "We can't find this payment page.",
    RATE_LIMITED: "Too many attempts from this connection. Wait a little and try again.",
    PROVIDER_UNAVAILABLE: "This person can't receive payments just yet.",
    NETWORK: "We couldn't reach Settle. Check your connection and try again.",
  };
  const text = code === "VALIDATION" ? message : (calm[code] ?? "Something went wrong on our side.");
  return `${/[.!?]$/.test(text) ? text : `${text}.`} Nothing has been sent.`;
}
