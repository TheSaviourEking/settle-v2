/**
 * How long something took, in the words of a message: seconds only when it was short, then whole minutes, and nothing
 * past an hour (`null`: say only that it arrived).
 */
export function arrivedIn(seconds: string): string | null {
  const s = /^\d+$/.test(seconds) ? Number(seconds) : NaN;
  if (!(s <= 3600)) return null;
  const [n, unit] = s < 60 ? [s, "second"] : [Math.round(s / 60), "minute"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}
