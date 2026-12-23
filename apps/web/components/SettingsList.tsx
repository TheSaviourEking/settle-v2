"use client";

import { Mark } from "@settle/ui";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { TopBar } from "./TopBar";
import { api, ApiError } from "../lib/api";
import { CRYPTO } from "../lib/copy";
import { notifyMeta, PUSH_CHANGED, readDevice, syncPush, type PushSettings, type PushState } from "../lib/push";
import { dailyText, tierRequiredLine, verifyHref, type LimitsView } from "../lib/verify";
import { useTwoPane } from "../lib/useLaptop";

interface SettingsMe {
  username: string;
  displayName: string;
  tier: number;
  canWithdraw: boolean;
}

/** A settings row that opens a page. */
function Row({ href, label, meta, path }: { href: string; label: string; meta: string; path: string }) {
  const here = path === href || path.startsWith(`${href}/`);
  return (
    <Link href={href} className="nrow" aria-current={here ? "page" : undefined}>
      <b>{label}</b>
      <span className="m">{meta}</span>
      <span className="cv" aria-hidden="true">
        ›
      </span>
    </Link>
  );
}

/** Below Tier 2 with withdrawals on: the API's TIER_REQUIRED words, and the hint that opens it. */
interface TierRequired {
  message: string;
  hint: string | null;
}

/**
 * The list of settings: the /settings screen on a phone, the left pane on a laptop. "Sending to a crypto wallet?" is there for someone who can withdraw (Tier 2, withdrawals on), and below
 * Tier 2 while withdrawals are on (Task 11 B7), where it says what opens it: `GET /v1/withdraw-addresses` answers
 * TIER_REQUIRED with the verify hint. WITHDRAWALS_OFF, or anything else, shows no disclosure and no crypto word. The Verify row says only the tier, never which ID is missing: D20 names a
 * missing ID on Settings › Verify and the recovery check-up alone.
 */
export function SettingsList() {
  const router = useRouter();
  const pathname = usePathname();
  const wide = useTwoPane();
  const index = pathname === "/settings";
  const shown = index || wide;
  // With two panes, /settings has Limits open beside the list.
  const path = index && wide ? "/settings/limits" : pathname;
  const [me, setMe] = useState<SettingsMe>();
  const [saved, setSaved] = useState<number>();
  const [daily, setDaily] = useState<string>();
  const [push, setPush] = useState<PushState>("none");
  const [open, setOpen] = useState(false);
  const [tierRequired, setTierRequired] = useState<TierRequired>();
  const [error, setError] = useState<string>();

  const readPush = useCallback(() => {
    void syncPush()
      .then(() => api<PushSettings>("/notifications"))
      .then(readDevice)
      .then(setPush)
      .catch(() => {});
  }, []);

  // The page beside the list can switch this device on or off.
  useEffect(() => {
    if (!shown) return;
    window.addEventListener(PUSH_CHANGED, readPush);
    return () => window.removeEventListener(PUSH_CHANGED, readPush);
  }, [shown, readPush]);

  // Read again on every page change: a page beside or under the list (Verify) can change what the rows say.
  useEffect(() => {
    if (!shown) return;
    setError(undefined);
    api<SettingsMe>("/me")
      .then((m) => {
        setMe(m);
        api<LimitsView>("/limits")
          .then((l) => setDaily(l.out.dailyUsd))
          .catch(() => {});
        readPush();
        // Asked of everyone: the answer says whether the disclosure shows, and what it says.
        api<{ addresses: unknown[] }>("/withdraw-addresses")
          .then((r) => {
            if (m.canWithdraw) setSaved(r.addresses.length);
            setTierRequired(undefined);
          })
          .catch((e: unknown) => {
            // The list stays mounted between pages: an answer that no longer asks for a tier takes the old one away.
            setTierRequired(e instanceof ApiError && e.code === "TIER_REQUIRED" ? { message: e.message, hint: tierRequiredLine(e) } : undefined);
          });
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
        else setError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
      });
  }, [router, shown, pathname, readPush]);

  return (
    <div className={`stl-screen stl-grain app-col set-list${index ? " is-index" : ""}`} role={index && !wide ? "main" : "region"} aria-label="Settings">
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
              <Row path={path} href="/settings/notifications" label="Notifications" meta={notifyMeta(push)} />
              <Row path={path} href="/settings/limits" label="Limits" meta={daily === undefined ? `Tier ${me.tier}` : `Tier ${me.tier}, ${dailyText(daily)} a day`} />
              <Row path={path} href="/settings/verify" label="Verify" meta={me.tier >= 2 ? `Verified, Tier ${me.tier}` : "Raise your limit"} />
              <Row path={path} href="/settings/recovery" label="Recovery" meta="Ways back in" />
              <Row path={path} href="/settings/privacy" label="Privacy" meta="What payers see" />
            </div>
            {me.canWithdraw || tierRequired ? (
              <div className={`disc st-disc${open ? " open" : ""}`}>
                <button type="button" aria-expanded={open} aria-controls="st-crypto" onClick={() => setOpen((o) => !o)}>
                  <span>{CRYPTO.disclosure}</span>
                  <span className="pm" aria-hidden="true" />
                </button>
                <div className="disc-body" id="st-crypto">
                  <div inert={!open}>
                    {!me.canWithdraw && tierRequired ? (
                      <div data-testid="crypto-tier">
                        <p className="small st-disc-p">{tierRequired.message}</p>
                        {tierRequired.hint ? (
                          <p className="small st-disc-p">
                            {tierRequired.hint}{" "}
                            <Link href={verifyHref("/settings/crypto")} className="linkish">
                              Verify
                            </Link>
                          </p>
                        ) : null}
                      </div>
                    ) : (
                      <>
                        <p className="small st-disc-p">{CRYPTO.disclosureBody}</p>
                        <div className="nrows">
                          <Link href="/settings/crypto" className="nrow" aria-current={path === "/settings/crypto" ? "page" : undefined}>
                            <b>Wallet addresses</b>
                            <span className="m">{saved === undefined ? "" : saved === 0 ? "None yet" : `${saved} added`}</span>
                            <span className="cv" aria-hidden="true">
                              ›
                            </span>
                          </Link>
                        </div>
                      </>
                    )}
                  </div>
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
