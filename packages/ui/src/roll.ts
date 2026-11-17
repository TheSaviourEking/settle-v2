export interface RollCell {
  char: string;
  changed: boolean;
}

/**
 * Odometer diff. One cell per character of `to`; a cell is `changed` when it differs from
 * the character at the same position counted from the right (so cents stay put when the
 * whole part gains a digit). With no previous value everything is changed.
 */
export function rollDigits(from: string, to: string): RollCell[] {
  const out: RollCell[] = [];
  for (let i = 0; i < to.length; i++) {
    const char = to.charAt(i);
    const fromIndex = from.length - (to.length - i);
    const prev = fromIndex >= 0 ? from.charAt(fromIndex) : undefined;
    out.push({ char, changed: prev !== char });
  }
  return out;
}

/** Forward distance on the 0-9 wheel, always 1..9 for a differing digit. */
export function rollDistance(from: number, to: number): number {
  return (((to - from) % 10) + 10) % 10;
}
