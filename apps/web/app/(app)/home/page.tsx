"use client";

import { Amount, Mark, Screen } from "@settle/ui";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useAppActivity } from "../../../components/ActivityProvider";
import { CopyButton } from "../../../components/CopyButton";
import { TopBar } from "../../../components/TopBar";
import { linkUrl } from "../../../lib/config";
import { payerInSentence, walletNotice } from "../../../lib/copy";
import { toUsd } from "../../../lib/money";
import type { ActivityItem } from "../../../lib/useActivity";

function when(iso: string): string {
  const d = new Date(iso);
  const t = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? `Today ${t}` : `${d.toLocaleDateString([], { day: "numeric", month: "short" })}, ${t}`;
}

function Row({ item }: { item: ActivityItem }) {
  return (
    <li className="app-row">
      <Mark seed={item.serial} size={34} />
      <span className="app-row-who">{payerInSentence(item.payerName)}</span>
      <span className="app-row-amt">
        <span aria-hidden="true">+</span>
        <Amount value={toUsd(item.amount)} size="row" />
      </span>
      <span className="app-row-sub">
        {when(item.createdAt)}, <Link href={`/r/${item.serial}`}>{item.serial}</Link>
      </span>
      <span className="app-chip">Received</span>
    </li>
  );
}

export default function Home() {
  const { me, items, error, retry } = useAppActivity();
  const [canShare, setCanShare] = useState(false);
  useEffect(() => setCanShare(typeof navigator.share === "function"), []);

  async function share() {
    if (!me) return;
    try {
      await navigator.share({ title: "Pay me on Settle", url: linkUrl(me.username) });
    } catch {
      /* dismissed */
    }
  }

  return (
    <Screen className="app-col">
      <TopBar />
      {error ? (
        <div className="home-err">
          <p role="alert" className="app-warn">
            {error}
          </p>
          <p className="small">We'll keep trying. Your money is safe.</p>
          <div className="btns">
            <button type="button" className="stl-btn stl-btn-line" onClick={retry}>
              Try again
            </button>
          </div>
        </div>
      ) : !me || !items ? (
        <p aria-live="polite" className="home-err">
          Loading
        </p>
      ) : (
        <div className="app-viewin">
          <div className="home-greet">
            <h1>{me.displayName}</h1>
            <span>@{me.username}</span>
          </div>
          <div data-testid="balance" className="home-bal">
            <Amount value={toUsd(me.balance)} size="hero" />
          </div>
          <p className="home-sub">Your dollars</p>
          {walletNotice(me.walletStatus) ? (
            <p className="small" data-testid="wallet-notice" aria-live="polite">
              {walletNotice(me.walletStatus)}
            </p>
          ) : null}

          <section className="linkcard" aria-label="Share your link">
            <h2 className="sect-h">Share your link</h2>
            <p className="lk">
              settleme.cash/<span>{me.username}</span>
            </p>
            <p className="small">Anyone can pay you with it.</p>
            <div className="btns">
              <CopyButton text={linkUrl(me.username)} />
              {canShare ? (
                <button type="button" className="stl-btn stl-btn-line" onClick={() => void share()}>
                  Share
                </button>
              ) : null}
              <Link href="/links/new" className="stl-btn stl-btn-line">
                Ask for an amount
              </Link>
            </div>
          </section>

          <section data-testid="activity" aria-label="Activity">
            <div className="sect">
              <h2 className="sect-h">Activity</h2>
              <Link href="/links" className="stl-btn stl-btn-quiet">
                Links
              </Link>
            </div>
            {items.length === 0 ? (
              <>
                <p className="empty-h">Share your link to get paid</p>
                <p className="small">Send it to a client in a chat or an email. When they pay, it shows up here the moment it lands.</p>
              </>
            ) : (
              <ul className="app-list">
                {items.map((i) => (
                  <Row key={i.serial} item={i} />
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </Screen>
  );
}
