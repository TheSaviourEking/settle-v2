"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { focusSoon } from "./focusSoon";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * The side drawer for one record (`.drawer` in the drawing): a veil, a title, the body and an optional foot. Esc and
 * the veil close it, Tab stays inside it (it is modal), and focus goes back where it was. The effect depends on `open`
 * only: `onClose` is read through a ref, so a parent's re-render never moves focus.
 */
export function Drawer({ open, title, onClose, children, foot }: { open: boolean; title: ReactNode; onClose: () => void; children: ReactNode; foot?: ReactNode }) {
  const panel = useRef<HTMLElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const closeFn = useRef(onClose);
  closeFn.current = onClose;

  useEffect(() => {
    if (!open) return;
    const back = document.activeElement;
    const cancelFocus = focusSoon(() => close.current, 40);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeFn.current();
        return;
      }
      if (e.key !== "Tab" || !panel.current) return;
      const items = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      const inside = panel.current.contains(document.activeElement);
      if (e.shiftKey && (document.activeElement === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      cancelFocus();
      document.removeEventListener("keydown", onKey);
      if (back instanceof HTMLElement) back.focus();
    };
  }, [open]);

  return (
    <>
      <div className={open ? "veil on" : "veil"} onClick={() => closeFn.current()} />
      <aside ref={panel} className={open ? "drawer on" : "drawer"} role="dialog" aria-modal="true" aria-label={typeof title === "string" ? title : "Details"} inert={!open}>
        <div className="dhead">
          <span className="small">{title}</span>
          <button ref={close} type="button" className="btn sm btn-line" onClick={() => closeFn.current()}>
            Close <span className="muted" aria-hidden="true">Esc</span>
          </button>
        </div>
        <div className="dbody">{children}</div>
        {foot ? <div className="dfoot">{foot}</div> : null}
      </aside>
    </>
  );
}
