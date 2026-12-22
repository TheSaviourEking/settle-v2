"use client";

import { Button, Screen } from "@settle/ui";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { SupportLink } from "../../components/Support";
import { TopBar } from "../../components/TopBar";
import { api, ApiError, postJson } from "../../lib/api";
import { SUPPORT_EMAIL } from "../../lib/copy";
import { NOT_ME_DONE, notMeViewOf, RECOVERY_COPY, restoredOf, type NotMeRestored, type NotMeView } from "../../lib/recovery";
import { SiteLink } from "../../components/Origins";

type View = NotMeView | "done";

/**
 * "It wasn't me", from the message the old email or phone got when a recovery changed the sign-in details. The
 * token in `?t=` is the only authority. `GET /v1/not-me/status` comes first and changes nothing: a live link shows
 * one button, "Stop it" (`POST /v1/not-me`), which puts the old details back where it can, signs every device out
 * and freezes money leaving. The done screen says what was put back (`restored`), and never more. A used link, or one that is expired or unknown, shows its own view; so does a press the API
 * refuses with NOT_ME_USED, by its `detail.state`.
 */
function NotMe() {
  // Read once and kept: the address bar loses `?t=` below, and Next.js syncs useSearchParams with it.
  const linkToken = useSearchParams().get("t") ?? "";
  const [token] = useState(linkToken);
  const [view, setView] = useState<View>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [restored, setRestored] = useState<NotMeRestored>("none");

  // The token leaves the address bar and this page's history entry once read (deferred item 296, M2): a link left
  // open on a shared browser must not let a later visitor freeze the account.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).has("t")) window.history.replaceState(window.history.state, "", window.location.pathname);
  }, []);

  useEffect(() => {
    if (!token || token.length > 512) {
      setView("expired");
      return;
    }
    api<{ status: string }>(`/not-me/status?t=${encodeURIComponent(token)}`)
      .then((r) => setView(notMeViewOf(r.status)))
      .catch((e: unknown) => {
        // A token the API can't read is no link at all; anything else (no answer) is said, and the link still works.
        if (e instanceof ApiError && e.code === "VALIDATION") setView("expired");
        else {
          setError(e instanceof ApiError && e.status > 0 ? e.message : RECOVERY_COPY.noAnswer);
          setView("live");
        }
      });
  }, [token]);

  async function stop() {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const r = await postJson<{ frozen: true; restored?: string }>("/not-me", { token });
      setRestored(restoredOf(r));
      setView("done");
    } catch (e) {
      if (e instanceof ApiError && e.code === "NOT_ME_USED") return setView(notMeViewOf(e.detail?.["state"]));
      setError(e instanceof ApiError && e.status > 0 ? e.message : RECOVERY_COPY.noAnswer);
      setBusy(false);
    }
  }

  if (!view) {
    return (
      <p aria-live="polite" className="home-err">
        Loading
      </p>
    );
  }

  if (view === "live") {
    return (
      <div className="su app-viewin" key="live">
        <div className="nm-top" />
        <h1 className="title">Stop this change?</h1>
        <p className="lede">The sign-in details on your Settle account were changed through account recovery. If that wasn&apos;t you, stop it now.</p>
        <ol className="del-list">
          <li>
            <b>We put your old sign-in details back where we can.</b> If we can&apos;t, we&apos;ll contact you.
          </li>
          <li>
            <b>We sign out every device,</b> including the one that made the change.
          </li>
          <li>
            <b>We freeze money leaving your account</b> while we check. You can still sign in, and getting paid still works.
          </li>
        </ol>
        <p className="small rc-after">If it was you, there&apos;s nothing to do. You can close this page.</p>
        {error ? (
          <p className="fmsg rc-msg" role="alert">
            {error}
          </p>
        ) : null}
        <div className="su-foot">
          <Button block disabled={busy} onClick={() => void stop()}>
            {busy ? "Stopping" : "Stop it"}
          </Button>
        </div>
      </div>
    );
  }

  if (view === "done") {
    const done = NOT_ME_DONE[restored];
    return (
      <div className="su app-viewin" key="done">
        <div className="nm-top" />
        <p className="lede rc-thanks">Thank you for telling us.</p>
        <h1 className="title">{done.title}</h1>
        <ol className="del-list rc-kv">
          <li>
            <b>{done.lead}</b> {done.rest}
          </li>
          <li>
            <b>Every device is signed out.</b>
          </li>
          <li>
            <b>Money can&apos;t leave your account</b> while we check. You can still sign in, and getting paid still works.
          </li>
        </ol>
        <p className="small rc-after">
          We&apos;ll message you when money can leave again. If you need us sooner, email <SupportLink />. You don&apos;t need to do anything now.
        </p>
        <div className="su-foot">
          <SiteLink href="/" className="stl-btn stl-btn-line stl-btn-block">
            Close
          </SiteLink>
        </div>
      </div>
    );
  }

  if (view === "used") {
    return (
      <div className="su app-viewin" key="used">
        <div className="nm-top" />
        <h1 className="title">This was already handled. Your money is safe.</h1>
        <p className="lede">
          Someone already used this link to stop the change. If you need us, email <SupportLink />.
        </p>
        <div className="su-foot">
          <SiteLink href="/" className="stl-btn stl-btn-line stl-btn-block">
            Close
          </SiteLink>
        </div>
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

export default function NotMePage() {
  return (
    <Screen className="app-col">
      <TopBar />
      <Suspense fallback={null}>
        <NotMe />
      </Suspense>
    </Screen>
  );
}
