"use client";

import { useEffect, useRef, type ReactNode } from "react";

/**
 * The side drawer for one record (`.drawer` in the drawing): a veil, a title, the body and an optional foot. Esc and
 * the veil close it, and focus goes back where it was.
 */
export function Drawer({ open, title, onClose, children, foot }: { open: boolean; title: ReactNode; onClose: () => void; children: ReactNode; foot?: ReactNode }) {
  const close = useRef<HTMLButtonElement>(null);
  const back = useRef<Element | null>(null);
  useEffect(() => {
    if (!open) return;
    back.current = document.activeElement;
    const t = setTimeout(() => close.current?.focus(), 40);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(t);
      document.removeEventListener("keydown", onKey);
      if (back.current instanceof HTMLElement) back.current.focus();
    };
  }, [open, onClose]);
  return (
    <>
      <div className={open ? "veil on" : "veil"} onClick={onClose} />
      <aside className={open ? "drawer on" : "drawer"} role="dialog" aria-modal="true" aria-label={typeof title === "string" ? title : "Details"} inert={!open}>
        <div className="dhead">
          <span className="small">{title}</span>
          <button ref={close} type="button" className="btn sm btn-line" onClick={onClose}>
            Close <span className="muted" aria-hidden="true">Esc</span>
          </button>
        </div>
        <div className="dbody">{children}</div>
        {foot ? <div className="dfoot">{foot}</div> : null}
      </aside>
    </>
  );
}
