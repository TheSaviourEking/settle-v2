"use client";

import { Mark } from "@settle/ui";
import { useEffect, useState } from "react";
import { ThemeSeg } from "../../../components/admin/ThemeSeg";
import { SIGNIN } from "../../../lib/admin/copy";
import { passkeyCancelled, passkeySignIn } from "../../../lib/admin/passkey";

/** Sign in with a passkey (`vSignin` in the drawing). No console around it. */
export default function AdminSignIn() {
  const [expired, setExpired] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setExpired(new URLSearchParams(window.location.search).get("expired") === "1"), []);

  const signIn = async () => {
    setBusy(true);
    setFailed(null);
    try {
      await passkeySignIn();
      window.location.assign("/admin");
    } catch (e) {
      setFailed(passkeyCancelled(e) ? SIGNIN.cancelled : SIGNIN.failed);
      setBusy(false);
    }
  };

  return (
    <main className="view auth">
      <ThemeSeg className="auth-theme" />
      <div className="auth-in">
        <Mark seed="settle" size={56} />
        <h1>{SIGNIN.title}</h1>
        {expired ? (
          <div className="ro" role="status">
            <p>{SIGNIN.expired}</p>
          </div>
        ) : null}
        <button type="button" className="btn btn-primary" onClick={() => void signIn()} disabled={busy}>
          {SIGNIN.button}
        </button>
        {failed ? (
          <p className="hint-err" role="alert">
            {failed}
          </p>
        ) : null}
        <p className="small">{SIGNIN.small}</p>
      </div>
    </main>
  );
}
