/** A status: weight, filled versus hollow dot, and text (`.chip` in the drawing). */
export function Chip({ state, label }: { state: string; label: string }) {
  return <span className={`chip ${state}`}>{label}</span>;
}
