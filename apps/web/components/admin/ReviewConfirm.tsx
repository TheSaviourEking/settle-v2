"use client";

import { ADMIN_ROLE_LABELS } from "@settle/contracts";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ApiError } from "../../lib/api";
import { GENERIC_ERROR } from "../../lib/admin/copy";
import { useAdmin } from "./AdminContext";
import { SudoLine } from "./SudoLine";

type Side = { label: string; value: ReactNode; sub?: string };

export type ReviewConfirmProps = {
  title: string;
  lead?: string;
  /** "Now, v4", the value, "Since …". */
  before: Side;
  /** "After, v5", the value, and when it applies. */
  after: Side;
  reason: string;
  impact?: string[];
  /** "Type CONFIRM to apply this change". */
  confirmLabel: string;
  button: string;
  /** Makes the change. Throws ApiError to show its words in place. */
  onConfirm: () => Promise<void>;
  onBack: () => void;
};

const WORD = "CONFIRM";
const lapsed = (sudoUntil: string): boolean => Date.now() >= new Date(sudoUntil).getTime();

/**
 * The review before a money setting changes (`.review` in the drawing): the old and new values side by side, when it
 * applies, who and why, what it does, then "Confirm it's you" when the last passkey check has lapsed and the typed
 * CONFIRM. A change refused for want of a passkey check asks for one and runs again.
 */
export function ReviewConfirm(p: ReviewConfirmProps) {
  const { me, setSudoUntil } = useAdmin();
  const id = useId();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needSudo, setNeedSudo] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const showSudo = needSudo || lapsed(me.sudoUntil);
  const ready = typed.trim() === WORD && !showSudo && !busy;

  useEffect(() => {
    const t = setTimeout(() => input.current?.focus(), 60);
    return () => clearTimeout(t);
  }, []);

  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await p.onConfirm();
    } catch (e) {
      if (e instanceof ApiError && e.code === "ADMIN_SUDO_REQUIRED") setNeedSudo(true);
      else setError(e instanceof ApiError ? e.message : GENERIC_ERROR);
    } finally {
      setBusy(false);
    }
  };

  const sudoDone = (until: string) => {
    setSudoUntil(until);
    if (needSudo) {
      setNeedSudo(false);
      void go();
    }
  };

  return (
    <div className="review" role="group" aria-labelledby={`${id}-t`}>
      <h2 id={`${id}-t`} style={{ fontSize: 15, fontWeight: 500 }}>
        {p.title}
      </h2>
      {p.lead ? <p className="lead">{p.lead}</p> : null}
      <div className="oldnew">
        <div className="old">
          <p className="k">{p.before.label}</p>
          <p className="v">{p.before.value}</p>
          {p.before.sub ? <p className="s">{p.before.sub}</p> : null}
        </div>
        <div>
          <p className="k">{p.after.label}</p>
          <p className="v">{p.after.value}</p>
          {p.after.sub ? <p className="s">{p.after.sub}</p> : null}
        </div>
      </div>
      <dl className="kv left" style={{ gridTemplateColumns: "72px minmax(0,1fr)" }}>
        <div>
          <dt>Reason</dt>
          <dd>{p.reason}</dd>
        </div>
        <div>
          <dt>Set by</dt>
          <dd>
            {me.name}, {ADMIN_ROLE_LABELS[me.role]}
          </dd>
        </div>
      </dl>
      {p.impact?.length ? (
        <div className="impact" style={{ marginTop: 12, border: 0, padding: 0 }}>
          {p.impact.map((l) => (
            <p key={l}>{l}</p>
          ))}
        </div>
      ) : null}
      {showSudo ? <SudoLine onDone={sudoDone} /> : null}
      <label className="typeconf">
        <span className="small">{p.confirmLabel}</span>
        <input
          ref={input}
          className="in"
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="characters"
          placeholder={WORD}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && ready) void go();
          }}
        />
      </label>
      {error ? (
        <p className="hint-err" role="alert" style={{ marginBottom: 12 }}>
          {error}
        </p>
      ) : null}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" className="btn sm btn-ink" disabled={!ready} onClick={() => void go()}>
          {p.button}
        </button>
        <button type="button" className="btn sm btn-quiet" onClick={p.onBack}>
          Back to edit
        </button>
      </div>
    </div>
  );
}
