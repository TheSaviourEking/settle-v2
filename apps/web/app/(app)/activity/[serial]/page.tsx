"use client";

import { Amount, Screen } from "@settle/ui";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { TopBar } from "../../../../components/TopBar";
import { api, ApiError } from "../../../../lib/api";
import { arrivedLine, ngnText, rateText, SETTLED, statusNote, usdText, type Payout } from "../../../../lib/cashout";
import { toUsd } from "../../../../lib/money";

const POLL_MS = 2_000;
const GIVE_UP_MS = 5 * 60_000;

const when = (iso: string): string => new Date(iso).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** A cash-out's status and receipt. Polls every 2 s for up to 5 minutes, or until it has settled. */
export default function PayoutStatusPage() {
  const router = useRouter();
  const { serial } = useParams<{ serial: string }>();
  const [payout, setPayout] = useState<Payout>();
  const [error, setError] = useState<string>();
  const [paused, setPaused] = useState(false); // polling stopped at the 5 minute mark
  const [round, setRound] = useState(0); // bumped to start polling again

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();

    async function poll(): Promise<void> {
      try {
        const p = await api<Payout>(`/cashouts/${encodeURIComponent(serial)}`);
        if (stopped) return;
        setPayout(p);
        setError(undefined);
        setPaused(false);
        if (SETTLED.includes(p.state)) return;
      } catch (e) {
        if (stopped) return;
        if (e instanceof ApiError && e.code === "UNAUTHENTICATED") return router.replace("/signin");
        if (e instanceof ApiError && e.code === "NOT_FOUND") return setError("We couldn't find that cash out.");
        setError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
      }
      if (Date.now() - started >= GIVE_UP_MS) return setPaused(true);
      timer = setTimeout(() => void poll(), POLL_MS);
    }
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [serial, router, round]);

  const again = useCallback(() => setRound((n) => n + 1), []);

  if (!payout) {
    return (
      <Screen className="app-col">
        <TopBar back="/home" />
        {error ? (
          <div className="home-err">
            <p role="alert" className="app-warn">
              {error}
            </p>
            <div className="btns">
              <Link href="/home" className="stl-btn stl-btn-line">
                Back to Home
              </Link>
            </div>
          </div>
        ) : (
          <p aria-live="polite" className="home-err">
            Loading
          </p>
        )}
      </Screen>
    );
  }

  const note = statusNote(payout.state, payout.amountUsd, payout.bank);
  const arrived = payout.state === "arrived";
  const back = payout.state === "back_in_balance";
  const headline = arrived ? arrivedLine(payout.bank, payout.seconds) : back ? undefined : `On its way to ${payout.bank}`;
  const figure = back ? (
    <Amount value={toUsd(payout.amountUsd)} size="hero" />
  ) : (
    <span data-testid="ngn-figure">{ngnText(arrived && payout.ngnOut !== null ? payout.ngnOut : payout.ngnNet)}</span>
  );

  return (
    <Screen className="app-col">
      <TopBar back="/home" />
      <div className="app-viewin">
        <div className="co-status" aria-live="polite" data-testid="payout-status" data-state={payout.state}>
          {headline ? <p className="l1">{headline}</p> : null}
          <p className="co-big">{figure}</p>
          {note ? (
            <p className="note" role="status">
              {note}
            </p>
          ) : null}
          {paused && !arrived && !back ? (
            <p className="note">
              We stopped checking for now. Your money is safe, and we'll tell you the moment it lands.{" "}
              <button type="button" className="stl-btn stl-btn-quiet" onClick={again}>
                Check again
              </button>
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="app-warn app-note">
              {error}
            </p>
          ) : null}
        </div>
        <dl className="kv">
          <div>
            <dt>You cashed out</dt>
            <dd>{usdText(payout.amountUsd)}</dd>
          </div>
          <div>
            <dt>Rate</dt>
            <dd>$1 = ₦{rateText(payout.effectiveRate)}</dd>
          </div>
          <div>
            <dt>To</dt>
            <dd>{payout.bank}</dd>
          </div>
          <div>
            <dt>Started</dt>
            <dd>{when(payout.createdAt)}</dd>
          </div>
          <div>
            <dt>Receipt</dt>
            <dd data-testid="payout-serial">{payout.serial}</dd>
          </div>
        </dl>
        <div className="btns">
          {back ? (
            <Link href="/cash-out" className="stl-btn stl-btn-line">
              Try again
            </Link>
          ) : null}
          <Link href="/home" className="stl-btn stl-btn-line">
            Done
          </Link>
        </div>
      </div>
    </Screen>
  );
}
