/** Control (Cc), format incl. bidi and zero-width (Cf), line and paragraph separators (Zl, Zp). */
const FORBIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * Cleans user-supplied display text: NFC, trimmed, whitespace collapsed. Null if it contains
 * control, bidi or zero-width characters (they can spoof a receipt) or is longer than `max`
 * code points (matching Postgres `char_length`). Whitespace is checked after collapsing, so
 * ordinary newlines and tabs become single spaces; other control characters are rejected first.
 */
export function cleanText(raw: string, max: number): string | null {
  // Tab, newline and other white-space controls are plain whitespace, not spoofing.
  const spaced = raw.normalize("NFC").replace(/[\t\n\r\f\v]+/g, " ");
  if (FORBIDDEN.test(spaced)) return null; // before collapsing: U+2028/2029 and U+0085 are \s too
  const text = spaced.replace(/\s+/g, " ").trim();
  return [...text].length > max ? null : text;
}
