const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "2026-03" as "March 2026". Anything else comes back empty, so a bad value never shows as nonsense. */
export function memberSince(value: string): string {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(value);
  return m ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : "";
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
