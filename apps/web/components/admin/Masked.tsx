import { USER } from "../../lib/admin/copy";

/**
 * A masked personal field. Shows the masked form; with `value` (a reveal that was granted and audited) the full one,
 * for 60 seconds. The Reveal link shows only when the admin may reveal.
 */
export function Masked({ masked, value, label, canReveal, onReveal }: { masked: string; value?: string | undefined; label: string; canReveal: boolean; onReveal: () => void }) {
  if (value !== undefined) {
    return (
      <>
        <span data-testid={`revealed-${label}`}>{value}</span> <span className="small">{USER.hidesIn}</span>
      </>
    );
  }
  return (
    <>
      <span>{masked}</span>
      {canReveal ? (
        <button type="button" className="copy" onClick={onReveal} aria-label={`Reveal ${label}`}>
          Reveal
        </button>
      ) : null}
    </>
  );
}
