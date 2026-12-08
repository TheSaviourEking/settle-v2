"use client";

import { Mark, Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { TopBar } from "../../../../components/TopBar";
import { TrustBlock } from "../../../../components/TrustBlock";
import { api, ApiError } from "../../../../lib/api";
import { memberSince } from "../../../../lib/pay";
import type { PublicProfile } from "../../../../lib/server";

interface Privacy {
  showMemberSince: boolean;
  showPaymentsReceived: boolean;
}

type Key = keyof Privacy;

/**
 * Settings › Privacy: what payers see on your page. The two switches change the public profile; the preview is
 * that profile as payers get it. A value hidden when the page opened is not known here until it is shown again.
 */
export default function PrivacySettings() {
  const router = useRouter();
  const [profile, setProfile] = useState<PublicProfile>();
  const [privacy, setPrivacy] = useState<Privacy>();
  const [known, setKnown] = useState<{ since: string | undefined; count: number | undefined }>({ since: undefined, count: undefined });
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<Key>();

  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
      else setError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
    },
    [router],
  );

  /** The public profile, as payers see it now. Remembers each value while it is shown. */
  const loadProfile = useCallback(async (username: string) => {
    const p = await api<PublicProfile>(`/public/${encodeURIComponent(username)}`);
    setProfile(p);
    setKnown((k) => ({
      since: p.memberSince !== null ? memberSince(p.memberSince) : k.since,
      count: p.paymentsReceived !== null ? p.paymentsReceived : k.count,
    }));
  }, []);

  useEffect(() => {
    Promise.all([api<{ username: string }>("/me"), api<Privacy>("/me/privacy")])
      .then(async ([me, pv]) => {
        setPrivacy(pv);
        await loadProfile(me.username);
      })
      .catch(fail);
  }, [fail, loadProfile]);

  async function toggle(key: Key) {
    if (!privacy || !profile || busy) return;
    const before = privacy;
    const next = { ...privacy, [key]: !privacy[key] };
    setPrivacy(next);
    setBusy(key);
    setError(undefined);
    try {
      setPrivacy(await api<Privacy>("/me/privacy", { method: "PATCH", body: JSON.stringify({ [key]: next[key] }) }));
      await loadProfile(profile.username);
    } catch (e) {
      setPrivacy(before);
      fail(e);
    } finally {
      setBusy(undefined);
    }
  }

  const rows: { key: Key; id: string; label: string; value: string | undefined }[] = [
    { key: "showMemberSince", id: "pv-since", label: "When you joined", value: known.since },
    { key: "showPaymentsReceived", id: "pv-count", label: "Payments received", value: known.count === undefined ? undefined : `${known.count} so far` },
  ];

  return (
    <Screen className="app-col">
      <TopBar back="/settings" />
      <div className="app-viewin">
        <div className="flowhead">
          <h1>Privacy</h1>
          <Link href="/settings" className="stl-btn stl-btn-quiet">
            Back
          </Link>
        </div>
        <h2 className="st-h">What payers see on your page</h2>
        <p className="small">Your verified name and username are always shown, so payers know who they're paying.</p>
        {error ? (
          <p role="alert" className="app-warn app-note">
            {error}
          </p>
        ) : null}
        {!privacy || !profile ? (
          error ? null : <p aria-live="polite">Loading</p>
        ) : (
          <>
            <div className="srows">
              {rows.map((r) => (
                <div className="srow" key={r.key}>
                  <b id={r.id}>{r.label}</b>
                  <span className="s">{r.value ?? (privacy[r.key] ? "" : "Hidden")}</span>
                  <button
                    type="button"
                    className="tg"
                    role="switch"
                    aria-checked={privacy[r.key]}
                    aria-labelledby={r.id}
                    disabled={busy !== undefined}
                    onClick={() => void toggle(r.key)}
                  />
                </div>
              ))}
            </div>
            <div className="pv" aria-label="Preview of your payment page" role="group">
              <div className="pv-id">
                <Mark seed={profile.username} size={44} framed />
                <div>
                  <b>{profile.displayName}</b>
                  <p className="small">@{profile.username}</p>
                </div>
              </div>
              <TrustBlock profile={profile} />
            </div>
          </>
        )}
        <p className="small">Payers never see your account number, email, phone or balance.</p>
      </div>
    </Screen>
  );
}
