"use client";

import { Button, Screen } from "@settle/ui";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { SiteLink } from "../../../components/Origins";
import { SupportLink } from "../../../components/Support";
import { TopBar } from "../../../components/TopBar";
import { ApiError, postJson } from "../../../lib/api";
import { SUPPORT_EMAIL } from "../../../lib/copy";
import { notMeViewOf, RECOVERY_COPY } from "../../../lib/recovery";

type View = "ask" | "done" | "used" | "expired";

/**
 * The new sign-in notice's link (design view `recover.device`). The token in `?t=` is the only authority and signs out
 * the browser that signed in, every sign-in it has. Nothing is asked of the API until "Sign it out" is pressed (`POST
 * /v1/not-me/device`): mail scanners open links. Nothing left to sign out shows "already signed out"; a token that names
 * no sign-in, the expired view.
 */
function Device() {
  // Read once and kept: the address bar loses `?t=` below, and Next.js syncs useSearchParams with it.
  const linkToken = useSearchParams().get("t") ?? "";
  const [token] = useState(linkToken);
  const [view, setView] = useState<View>(token && token.length <= 512 ? "ask" : "expired");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  // The token leaves the address bar and this page's history entry once read, as on /not-me.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).has("t")) window.history.replaceState(window.history.state, "", window.location.pathname);
  }, []);

  async function signOut() {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await postJson<{ signedOut: true }>("/not-me/device", { token });
      setView("done");
    } catch (e) {
      if (e instanceof ApiError && e.code === "NOT_ME_USED") return setView(notMeViewOf(e.detail?.["state"]) === "used" ? "used" : "expired");
      if (e instanceof ApiError && e.code === "VALIDATION") return setView("expired");
      setError(e instanceof ApiError && e.status > 0 ? e.message : RECOVERY_COPY.noAnswer);
      setBusy(false);
    }
  }

  const close = (label: string) => (
    <SiteLink href="/" className="stl-btn stl-btn-line stl-btn-block">
      {label}
    </SiteLink>
  );

  if (view === "ask") {
    return (
      <div className="su app-viewin" key="ask">
        <div className="nm-top" />
        <h1 className="title">Wasn&apos;t you? Sign that device out.</h1>
        <p className="lede">This signs out the device in our message. Your other devices stay signed in.</p>
        {error ? (
          <p className="fmsg rc-msg" role="alert">
            {error}
          </p>
        ) : null}
        <div className="su-foot">
          <Button block disabled={busy} onClick={() => void signOut()}>
            {busy ? "Signing it out" : "Sign it out"}
          </Button>
          {close("It was me")}
        </div>
      </div>
    );
  }

  if (view === "done") {
    return (
      <div className="su app-viewin" key="done">
        <div className="nm-top" />
        <h1 className="title">That device is signed out.</h1>
        <p className="lede">To sign in, it had to have a code we sent you. Someone may be able to read your email or texts. If you use email with Settle, change that email&apos;s password now.</p>
        <p className="small rc-after">
          Something missing or moved? Email <SupportLink />.
        </p>
        <div className="su-foot">{close("Close")}</div>
      </div>
    );
  }

  if (view === "used") {
    return (
      <div className="su app-viewin" key="used">
        <div className="nm-top" />
        <h1 className="title">That device is already signed out.</h1>
        <p className="lede">
          There&apos;s nothing more to do here. If you need us, email <SupportLink />.
        </p>
        <div className="su-foot">{close("Close")}</div>
      </div>
    );
  }

  return (
    <div className="su app-viewin" key="expired">
      <div className="nm-top" />
      <h1 className="title">This link has expired.</h1>
      <p className="lede">
        If something looks wrong, <SupportLink>contact us</SupportLink>.
      </p>
      <div className="su-foot">
        <a className="stl-btn stl-btn-line stl-btn-block" href={`mailto:${SUPPORT_EMAIL}`}>
          Email {SUPPORT_EMAIL}
        </a>
      </div>
    </div>
  );
}

export default function NotMeDevicePage() {
  return (
    <Screen className="app-col">
      <TopBar />
      <Suspense fallback={null}>
        <Device />
      </Suspense>
    </Screen>
  );
}
