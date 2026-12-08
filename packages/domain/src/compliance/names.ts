import type { PersonName } from "@settle/contracts";

/** Letters are compared without case, diacritics, apostrophes or hyphens; everything else that is not a letter or digit separates tokens. */
function tokens(s: string): string[] {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['‘’ʼ`´]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0);
}

/** Removes one occurrence of `t` from `pool`; false when there is none. */
function take(pool: string[], t: string): boolean {
  const i = pool.indexOf(t);
  if (i < 0) return false;
  pool.splice(i, 1);
  return true;
}

/**
 * Whether the name an ID provider returned and the bank account's name are the same person (D3). Words
 * are compared whole and in any order. Every word of the ID's first and last name must appear on the
 * bank name; the bank name may add or drop only the ID's middle names. Initials, titles, other extra
 * or missing words, a shared surname alone, and a name with no first or last word are all a mismatch:
 * when in doubt the answer is "mismatch", because a match lets someone raise a tier or recover an account.
 */
export function namesMatch(id: PersonName, bankName: string): "match" | "mismatch" {
  const first = tokens(id.first);
  const last = tokens(id.last);
  const middle = id.middle === null ? [] : tokens(id.middle);
  const bank = tokens(bankName);
  if (first.length === 0 || last.length === 0 || bank.length < 2) return "mismatch";
  for (const t of [...first, ...last]) if (!take(bank, t)) return "mismatch";
  for (const t of bank) if (!take(middle, t)) return "mismatch";
  return "match";
}
