"use client";

import { ADMIN_ROLE_LABELS } from "@settle/contracts";
import { Mark } from "@settle/ui";
import { useEffect, useRef, useState } from "react";
import { ThemeSeg } from "../../../components/admin/ThemeSeg";
import { ApiError } from "../../../lib/api";
import { JOIN, SIGNIN } from "../../../lib/admin/copy";
import { joinTokenOf } from "../../../lib/admin/join";
import { openInvite, passkeyCancelled, passkeyJoin, type JoinInvite } from "../../../lib/admin/passkey";

declare global {
  interface Window {
    __settleJoin?: string;
  }
}

/** The token the page's first script took from the address bar; else (no script) read and removed here. Never logged. */
function takeToken(): string {
  const early = window.__settleJoin;
  delete window.__settleJoin;
  if (early !== undefined) return early;
  const { token, clean } = joinTokenOf(window.location.href);
  if (window.location.hash || window.location.search) window.history.replaceState(null, "", clean);
  return token;
}

type State = { kind: "opening" } | { kind: "open"; invite: JoinInvite | null; who: { inviter: string; role: string } } | { kind: "expired" };

/** Joining from an invite (`vJoin` in the drawing): who invited you and as what, then your first passkey. */
export function JoinView() {
  const token = useRef<string | null>(null);
  const [state, setState] = useState<State>({ kind: "opening" });
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (token.current !== null) return; // Strict mode runs effects twice; the token is taken once.
    token.current = takeToken();
    if (!token.current) {
      setState({ kind: "expired" });
      return;
    }
    openInvite(token.current).then(
      (invite) => setState({ kind: "open", invite, who: { inviter: invite.inviter, role: ADMIN_ROLE_LABELS[invite.role] } }),
      () => setState({ kind: "expired" }),
    );
  }, []);

  const join = async () => {
    if (state.kind !== "open" || !token.current) return;
    setBusy(true);
    setFailed(null);
    try {
      await passkeyJoin(token.current, state.invite ?? undefined);
      window.location.assign("/admin");
    } catch (e) {
      if (e instanceof ApiError && e.code === "ADMIN_INVITE_INVALID") setState({ kind: "expired" });
      else {
        // The challenge may be spent: the next try opens the invite again.
        setState({ ...state, invite: null });
        setFailed(passkeyCancelled(e) ? SIGNIN.cancelled : SIGNIN.failed);
      }
      setBusy(false);
    }
  };

  return (
    <main className="view auth">
      <ThemeSeg className="auth-theme" />
      <div className="auth-in">
        <Mark seed="settle" size={56} />
        {state.kind === "open" ? (
          <>
            <h1>{JOIN.invited(state.who.inviter, state.who.role)}</h1>
            <p>{JOIN.lede}</p>
            <button type="button" className="btn btn-primary" onClick={() => void join()} disabled={busy}>
              {JOIN.button}
            </button>
            {failed ? (
              <p className="hint-err" role="alert">
                {failed}
              </p>
            ) : null}
            <p className="small">{JOIN.small}</p>
          </>
        ) : (
          <>
            <h1>{JOIN.title}</h1>
            {state.kind === "expired" ? (
              <div className="ro" role="status">
                <p>{JOIN.expired}</p>
              </div>
            ) : null}
          </>
        )}
      </div>
    </main>
  );
}
