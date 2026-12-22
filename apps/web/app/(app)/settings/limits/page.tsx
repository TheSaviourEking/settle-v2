"use client";

import { verificationRefusalWords } from "@settle/contracts";
import { Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type CSSProperties } from "react";
import { WithSupport } from "../../../../components/Support";
import { TopBar } from "../../../../components/TopBar";
import { api, ApiError } from "../../../../lib/api";
import { DOCUMENT_NAME, ID_NAMES, joinIdNames } from "../../../../lib/copy";
import { limitsCopy, loadFailure, tierRows, type LimitsView, type TierRow, type VerificationView } from "../../../../lib/verify";

/** What a tier row offers. Every way up goes through `/settings/verify`, which routes by tier. */
function TierAction({ row, ids }: { row: TierRow; ids: string }) {
  switch (row.state) {
    case "here":
      return <span className="chip settled">You&apos;re here</span>;
    case "done":
      return <span className="chip sent">Done</span>;
    case "verify":
      return (
        <Link href="/settings/verify" className="stl-btn stl-btn-primary">
          Verify your {ids}
        </Link>
      );
    case "after-tier-2":
      return <span className="small">Open to you after Tier 2</span>;
    case "needs-ids":
      return <span className="small">Opens when your {ids} are both on file</span>;
    case "checking":
      return <span className="chip pending">Checking. The result will show here.</span>;
    case "not-open":
      return <span className="small">Not open yet</span>;
    case "add-document":
      return (
        <Link href="/settings/verify" className="stl-btn stl-btn-line">
          Add an {DOCUMENT_NAME}
        </Link>
      );
  }
}

/** Settings › Limits: what is left today, and what each tier unlocks. Cash-outs and sends count together. */
export default function Limits() {
  const router = useRouter();
  const [limits, setLimits] = useState<LimitsView>();
  const [view, setView] = useState<VerificationView>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    Promise.all([api<LimitsView>("/limits"), api<VerificationView>("/verify")])
      .then(([l, v]) => {
        setLimits(l);
        setView(v);
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
        else setError(loadFailure(e));
      });
  }, [router]);

  if (error || !limits || !view) {
    return (
      <Screen className="app-col">
        <TopBar back="/settings" />
        {error ? (
          <div className="home-err">
            <p role="alert" className="app-warn">
              {error}
            </p>
          </div>
        ) : (
          <p aria-live="polite" className="home-err">
            Loading
          </p>
        )}
      </Screen>
    );
  }

  const c = limitsCopy(limits);
  const rows = tierRows(limits, view);
  const tier2Label = limits.tiers.find((t) => t.tier === 2)?.label ?? "";
  const ids = view.idKinds.length > 0 ? joinIdNames(view.idKinds) : tier2Label;
  // Someone with no email is told here; everyone else had the email.
  const refused = view.refused ? verificationRefusalWords(view.refused, { ninLabel: ID_NAMES.nin, bvnLabel: ID_NAMES.bvn }, true) : null;
  return (
    <Screen className="app-col">
      <TopBar back="/settings" />
      <div className="app-viewin">
        <div className="flowhead">
          <h1>Limits</h1>
          <Link href="/settings" className="stl-btn stl-btn-quiet">
            Back
          </Link>
        </div>
        <p className="small">Left to cash out or send today</p>
        <p className="lim-fig" data-testid="limits-left">
          {c.left}
        </p>
        <div className="meter" style={{ "--w": `${c.share}%` } as CSSProperties} aria-hidden="true">
          <i />
        </div>
        <div className="timer">
          <span data-testid="limits-used">{c.used}</span>
          <span>{c.resets}</span>
        </div>
        <h2 className="st-h why-h">What each tier unlocks</h2>
        <p className="small">Cash-outs and sends count together. Getting paid is never paused by a limit.</p>
        {refused && (
          <section className="nudge" aria-labelledby="refused-h" data-testid="limits-refused" style={{ margin: "14px 0 20px" }}>
            <h2 id="refused-h" className="nudge-h">
              {refused.title}.
            </h2>
            <p>{refused.first}</p>
            <p className="small" style={{ marginTop: 10 }}>
              <WithSupport text={refused.then} />
            </p>
          </section>
        )}
        <div className="tiers">
          {rows.map((r) => (
            <div key={r.tier} className={`tier${r.state === "done" ? " past" : ""}`} data-testid={`tier-${r.tier}`}>
              <div className="tr">
                <b>Tier {r.tier}</b>
                <span className="tv">{r.daily} a day</span>
              </div>
              <p className="tw">{r.what}</p>
              <div className="ta">
                <TierAction row={r} ids={ids} />
              </div>
            </div>
          ))}
        </div>
        <p className="small" style={{ marginTop: 16 }}>
          Limits are set by Settle and can change. Today&apos;s numbers are always here.
        </p>
      </div>
    </Screen>
  );
}
