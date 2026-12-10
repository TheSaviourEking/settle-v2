const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const pad = (n: number): string => String(n).padStart(2, "0");

/** `yyyy-mm-dd` when the parts name a real calendar day, else null. */
function iso(year: number, month: number, day: number): string | null {
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return `${String(year).padStart(4, "0")}-${pad(month)}-${pad(day)}`;
}

/**
 * A date of birth as the vendor sends it, normalised to `yyyy-mm-dd` (the port's format, which `confirmId` sends
 * on). The vendor's endpoints and examples disagree, so three formats are read: `YYYY-MM-DD`, `DD-MM-YYYY` and
 * `DD-Mon-YYYY` (`15-Apr-1985`). Anything else, or a day that does not exist, is null: never a guess.
 */
export function normaliseDob(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return iso(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(s);
  if (m) return iso(Number(m[3]), Number(m[2]), Number(m[1]));
  m = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(s);
  if (m) {
    const month = MONTHS.indexOf((m[2] ?? "").toLowerCase());
    return month < 0 ? null : iso(Number(m[3]), month + 1, Number(m[1]));
  }
  return null;
}
