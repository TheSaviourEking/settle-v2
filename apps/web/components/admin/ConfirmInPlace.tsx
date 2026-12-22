"use client";

import { ADMIN_ROLE_LABELS } from "@settle/contracts";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ApiError } from "../../lib/api";
import { CONFIRM, GENERIC_ERROR } from "../../lib/admin/copy";
import { useAdmin } from "./AdminContext";
import { focusSoon } from "./focusSoon";
import { SudoLine } from "./SudoLine";

export type ConfirmProps = {
  open: boolean;
  title: string;
  why?: string;
  extra?: ReactNode;
  /** The button's words, for example "Freeze user". */
  button: string;
  placeholder?: string;
  /** The field's label and its empty error, when the text is not a reason (an internal note). */
  fieldLabel?: string;
  emptyError?: string;
  /** Changes that need a passkey check in the last 5 minutes (`NEEDS_SUDO`). */
  sudo: boolean;
  /** Runs the change with the typed text. Throws ApiError to show its words in place. */
  onConfirm: (text: string) => Promise<void>;
  onCancel: () => void;
};

const lapsed = (sudoUntil: string): boolean => Date.now() >= new Date(sudoUntil).getTime();

/**
 * The in-page confirm (`confirmBlock` in the drawing): title, why, an optional extra, the reason (required, saved to
 * the audit log), the button, Cancel, and who it is logged as. It opens in place under the action, never as a modal.
 * A change that needs sudo shows "Confirm it's you" first, and again when the API answers ADMIN_SUDO_REQUIRED, then
 * retries.
 */
export function ConfirmInPlace(p: ConfirmProps) {
  const { me, setSudoUntil } = useAdmin();
  const id = useId();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [needSudo, setNeedSudo] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const showSudo = p.sudo && (needSudo || lapsed(me.sudoUntil));

  const cancel = useRef(p.onCancel);
  cancel.current = p.onCancel;

  // Each time it opens: a clean slate (no text, error or pending passkey check) and the reason field focused. When it
  // closes, by Cancel, Esc or a finished change, focus goes back to whatever opened it.
  useEffect(() => {
    if (!p.open) return;
    const opener = document.activeElement;
    setText("");
    setError(null);
    setNeedSudo(false);
    const cancelFocus = focusSoon(() => area.current, 60);
    return () => {
      cancelFocus();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [p.open]);

  const go = async () => {
    const t = text.trim();
    if (!t) {
      setError(p.emptyError ?? CONFIRM.emptyReason);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await p.onConfirm(t);
    } catch (e) {
      if (e instanceof ApiError && e.code === "ADMIN_SUDO_REQUIRED") setNeedSudo(true);
      else setError(e instanceof ApiError ? e.message : GENERIC_ERROR);
    } finally {
      setBusy(false);
    }
  };

  const sudoDone = (until: string) => {
    setSudoUntil(until);
    // The change was refused for want of a check: run it again now that there is one.
    if (needSudo) {
      setNeedSudo(false);
      void go();
    }
  };

  return (
    <div className={p.open ? "confirm on" : "confirm"}>
      <div>
        {/* Closed, nothing is rendered: no hidden button can be found, focused or read out. */}
        {p.open ? (
          <div
            className="cf"
            role="group"
            aria-labelledby={`${id}-t`}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                cancel.current();
              }
            }}
          >
            <h3 id={`${id}-t`}>{p.title}</h3>
            {p.why ? <p className="why">{p.why}</p> : null}
            {p.extra}
            {showSudo ? <SudoLine onDone={sudoDone} /> : null}
            <label>
              {p.fieldLabel ?? CONFIRM.reasonLabel}
              <textarea ref={area} className="in" rows={2} value={text} placeholder={p.placeholder ?? CONFIRM.reasonPlaceholder} onChange={(e) => setText(e.target.value)} />
            </label>
            {error ? (
              <p className="hint-err" role="alert" style={{ whiteSpace: "pre-line" }}>
                {error}
              </p>
            ) : null}
            <div className="row">
              <button type="button" className="btn sm btn-ink" disabled={busy || showSudo} onClick={() => void go()}>
                {p.button}
              </button>
              <button type="button" className="btn sm btn-quiet" onClick={p.onCancel}>
                {CONFIRM.cancel}
              </button>
              <span className="small">{CONFIRM.loggedAs(me.name, ADMIN_ROLE_LABELS[me.role])}</span>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
