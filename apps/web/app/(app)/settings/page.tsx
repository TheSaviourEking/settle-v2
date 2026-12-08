"use client";

import { Mark, Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { TopBar } from "../../../components/TopBar";
import { api, ApiError } from "../../../lib/api";
import { CRYPTO } from "../../../lib/copy";

interface SettingsMe {
  username: string;
  displayName: string;
  canWithdraw: boolean;
}

/**
 * Settings. "Sending to a crypto wallet?" is there only for someone who can withdraw (Tier 2, withdrawals on):
 * everyone else never sees a crypto word.
 */
export default function Settings() {
  const router = useRouter();
  const [me, setMe] = useState<SettingsMe>();
  const [saved, setSaved] = useState<number>();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    api<SettingsMe>("/me")
      .then((m) => {
        setMe(m);
        if (m.canWithdraw) {
          api<{ addresses: unknown[] }>("/withdraw-addresses")
            .then((r) => setSaved(r.addresses.length))
            .catch(() => {});
        }
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
        else setError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
      });
  }, [router]);

  return (
    <Screen className="app-col">
      <TopBar back="/home" />
      <div className="app-viewin">
        <div className="flowhead">
          <h1>Settings</h1>
          <Link href="/home" className="stl-btn stl-btn-quiet">
            Done
          </Link>
        </div>
        {error ? (
          <p role="alert" className="app-warn">
            {error}
          </p>
        ) : !me ? (
          <p aria-live="polite">Loading</p>
        ) : (
          <>
            <div className="st-id">
              <Mark seed={me.username} size={56} framed />
              <div>
                <b>{me.displayName}</b>
                <p className="small">@{me.username}</p>
              </div>
            </div>
            <div className="nrows">
              <Link href="/settings/privacy" className="nrow">
                <b>Privacy</b>
                <span className="m">What payers see</span>
                <span className="cv" aria-hidden="true">
                  ›
                </span>
              </Link>
            </div>
            {me.canWithdraw ? (
              <div className={`disc st-disc${open ? " open" : ""}`}>
                <button type="button" aria-expanded={open} aria-controls="st-crypto" onClick={() => setOpen((o) => !o)}>
                  <span>{CRYPTO.disclosure}</span>
                  <span className="pm" aria-hidden="true" />
                </button>
                <div className="disc-body" id="st-crypto">
                  <div inert={!open}>
                    <p className="small st-disc-p">{CRYPTO.disclosureBody}</p>
                    <div className="nrows">
                      <Link href="/settings/crypto" className="nrow">
                        <b>Wallet addresses</b>
                        <span className="m">{saved === undefined ? "" : saved === 0 ? "None yet" : `${saved} added`}</span>
                        <span className="cv" aria-hidden="true">
                          ›
                        </span>
                      </Link>
                    </div>
                  </div>
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>
    </Screen>
  );
}
