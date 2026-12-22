/**
 * Focuses `target` after `ms` (it opens with a transition), unless focus has moved since: whoever is already in another
 * field keeps it, so what they type never lands in the wrong one. Returns the cancel.
 */
export function focusSoon(target: () => HTMLElement | null, ms: number): () => void {
  const from = document.activeElement;
  const t = setTimeout(() => {
    const now = document.activeElement;
    if (now === from || now === null || now === document.body) target()?.focus();
  }, ms);
  return () => clearTimeout(t);
}
