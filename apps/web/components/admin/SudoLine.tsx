"use client";

import { useState } from "react";
import { SUDO } from "../../lib/admin/copy";
import { passkeySudo } from "../../lib/admin/passkey";

/** "Confirm it's you": a passkey check, above a change, when the last one was more than 5 minutes ago. */
export function SudoLine({ onDone }: { onDone: (sudoUntil: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const check = async () => {
    setBusy(true);
    setFailed(false);
    try {
      onDone(await passkeySudo());
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="sudo" data-sudo>
      <p>
        <b>{SUDO.title}</b>
        <span className="small">{failed ? "That passkey didn't work. Try again." : SUDO.why}</span>
      </p>
      <button type="button" className="btn sm btn-line" onClick={() => void check()} disabled={busy}>
        {SUDO.button}
      </button>
    </div>
  );
}
