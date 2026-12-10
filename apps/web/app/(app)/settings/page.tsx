"use client";

import { Mark, Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { TopBar } from "../../../components/TopBar";
import { api, ApiError } from "../../../lib/api";
import { CRYPTO } from "../../../lib/copy";
import { dailyText, type LimitsView } from "../../../lib/verify";

interface SettingsMe {
  username: string;
  displayName: string;
  tier: number;
  canWithdraw: boolean;
}

/** A settings row that opens a page. */
function Row({ href, label, meta }: { href: string; label: string; meta: string }) {
  return (
    <Link href={href} className="nrow">
      <b>{label}</b>
      <span className="m">{meta}</span>
      <span className="cv" aria-hidden="true">
        ›
      </span>
    </Link>
  );
}

/**
 * Settings. "Sending to a crypto wallet?" is there only for someone who can withdraw (Tier 2, withdrawals on):
 * everyone else never sees a crypto word. The Verify row says only the tier, never which ID is missing: D20 names a
 * missing ID on Settings › Verify and the recovery check-up alone.
 */
export default function Settings() {
  const router = useRouter();
  const [me, setMe] = useState<SettingsMe>();
  const [saved, setSaved] = useState<number>();
  const [daily, setDaily] = useState<string>();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    api<SettingsMe>("/me")
      .then((m) => {
        setMe(m);
        api<LimitsView>("/limits")
          .then((l) => setDaily(l.out.dailyUsd))
          .catch(() => {});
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
              <Row href="/settings/limits" label="Limits" meta={daily === undefined ? `Tier ${me.tier}` : `Tier ${me.tier}, ${dailyText(daily)} a day`} />
              <Row href="/settings/verify" label="Verify" meta={me.tier >= 2 ? `Verified, Tier ${me.tier}` : "Raise your limit"} />
              <Row href="/settings/recovery" label="Recovery" meta="Ways back in" />
              <Row href="/settings/privacy" label="Privacy" meta="What payers see" />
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
