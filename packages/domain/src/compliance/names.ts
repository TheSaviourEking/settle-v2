import type { PersonName } from "@settle/contracts";

/** Letters are compared without case, diacritics, apostrophes or hyphens; everything else that is not a letter or digit separates tokens. */
function tokens(s: string): string[] {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/['\u2018\u2019\u02bc`\u00b4]/g, "")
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
 * are compared whole and in any order, ignoring case, diacritics and apostrophes (a hyphen splits a word).
 * It is a match when every word of the ID's first and last name appears among the bank name's words
 * (a repeated word must appear as often); extra bank words such as titles or middle names are allowed.
 * An initial for a name, a missing first or last word, a bank name of one word, or an ID with no first or
 * last word is a mismatch: when in doubt the answer is "mismatch", because a match lets someone raise a
 * tier or recover an account.
 */
export function namesMatch(id: PersonName, bankName: string): "match" | "mismatch" {
  const first = tokens(id.first);
  const last = tokens(id.last);
  const bank = tokens(bankName);
  if (first.length === 0 || last.length === 0 || bank.length < 2) return "mismatch";
  for (const t of [...first, ...last]) if (!take(bank, t)) return "mismatch";
  return "match";
}
