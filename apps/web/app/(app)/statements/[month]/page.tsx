"use client";

import { Screen } from "@settle/ui";
import Link from "next/link";
import { notFound, useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { TopBar } from "../../../../components/TopBar";
import { api, ApiError } from "../../../../lib/api";
import { STATEMENT, statementPage, type StatementView } from "../../../../lib/statement";
import { loadFailure } from "../../../../lib/verify";

/** One month's money in and out. The same rows print (globals.css, `.statement`). */
export default function Statement() {
  const router = useRouter();
  const { month } = useParams<{ month: string }>();
  const [view, setView] = useState<StatementView>();
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string>();

  const load = useCallback(() => {
    setError(undefined);
    api<StatementView>(`/statements/${encodeURIComponent(month)}`)
      .then(setView)
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
        else if (e instanceof ApiError && e.code === "NOT_FOUND") setMissing(true);
        else setError(loadFailure(e));
      });
  }, [month, router]);

  useEffect(load, [load]);

  if (missing) notFound();
  if (!view) {
    return (
      <Screen className="app-col">
        <TopBar back="/home" />
        {error ? (
          <div className="home-err">
            <p role="alert" className="app-warn">
              {error}
            </p>
            <button type="button" className="stl-btn stl-btn-line" onClick={load}>
              Try again
            </button>
          </div>
        ) : (
          <p aria-live="polite" className="home-err">
            Loading
          </p>
        )}
      </Screen>
    );
  }

  const page = statementPage(view);
  return (
    <Screen className="app-col is-list statement">
      <TopBar />
      <div className="app-viewin">
        <div className="flowhead">
          <h1>{page.title}</h1>
          <Link href="/home" className="stl-btn stl-btn-quiet">
            Done
          </Link>
        </div>
        <div className="review-big">
          <p className="lbl">{page.closingLabel}</p>
          <div className="st-figure" data-testid="statement-closing">
            {page.closing}
          </div>
        </div>
        <dl className="kv">
          {page.rows.map((r) => (
            <div key={r.label} className={r.strong ? "strong" : undefined}>
              <dt>
                {r.label}
                {r.note ? <span className="s">{r.note}</span> : null}
              </dt>
              <dd>{r.value}</dd>
            </div>
          ))}
        </dl>
        <p className="small st-about">{STATEMENT.about}</p>
        <button type="button" className="stl-btn stl-btn-line stl-btn-block st-print" onClick={() => window.print()}>
          {STATEMENT.print}
        </button>
      </div>
    </Screen>
  );
}
