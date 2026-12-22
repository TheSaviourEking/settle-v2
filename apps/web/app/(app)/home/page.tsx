"use client";

import { Amount, Mark, Screen } from "@settle/ui";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useAppActivity } from "../../../components/ActivityProvider";
import { CopyButton } from "../../../components/CopyButton";
import { MoneyOutNotice } from "../../../components/MoneyOutNotice";
import { PushCard, usePushCard } from "../../../components/PushCard";
import { TopBar } from "../../../components/TopBar";
import { linkText, linkUrl } from "../../../lib/config";
import { payerInSentence, walletNotice } from "../../../lib/copy";
import { api } from "../../../lib/api";
import { cashoutLine, moneyOutBanner, type CashoutOptions } from "../../../lib/cashout";
import { sentLine } from "../../../lib/send";
import { toUsd } from "../../../lib/money";
import { firstPaymentGate, isMoneyOut, type ActivityItem } from "../../../lib/useActivity";
import { SiteLink, useLinkOrigin } from "../../../components/Origins";

function when(iso: string): string {
  const d = new Date(iso);
  const t = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? `Today ${t}` : `${d.toLocaleDateString([], { day: "numeric", month: "short" })}, ${t}`;
}

function CashOutRow({ item }: { item: ActivityItem }) {
  const line = cashoutLine(item.label ?? null, item.status ?? null);
  const voided = line.sign === "";
  return (
    <li className={`app-row${voided ? " is-void" : ""}`}>
      <span className="app-pmk" aria-hidden="true">
        ₦
      </span>
      <span className="app-row-who">{line.who}</span>
      <span className="app-row-amt">
        {line.sign ? <span aria-hidden="true">{line.sign}</span> : null}
        <Amount value={toUsd(item.amount)} size="row" />
      </span>
      <span className="app-row-sub">
        {voided && item.status === "back_in_balance" ? "Didn't go through, " : ""}
        {when(item.createdAt)}, <Link href={`/activity/${item.serial}`}>{item.serial}</Link>
      </span>
      <span className="app-chip">{line.chip}</span>
    </li>
  );
}

function SentRow({ item }: { item: ActivityItem }) {
  const line = sentLine(item.label ?? null, item.status ?? null);
  const voided = line.sign === "";
  return (
    <li className={`app-row${voided ? " is-void" : ""}`}>
      <span className="app-row-who">{line.who}</span>
      <span className="app-row-amt">
        {line.sign ? <span aria-hidden="true">{line.sign}</span> : null}
        <Amount value={toUsd(item.amount)} size="row" />
      </span>
      <span className="app-row-sub">
        {voided ? "Didn't go through, " : ""}
        {when(item.createdAt)}, <Link href={`/activity/${item.serial}`}>{item.serial}</Link>
      </span>
      <span className="app-chip">{line.chip}</span>
    </li>
  );
}

function Row({ item }: { item: ActivityItem }) {
  if (item.kind === "cash_out") return <CashOutRow item={item} />;
  if (item.kind === "sent" || item.kind === "withdrawal") return <SentRow item={item} />;
  return (
    <li className="app-row">
      <Mark seed={item.serial} size={34} />
      <span className="app-row-who">{item.label ?? payerInSentence(item.payerName)}</span>
      <span className="app-row-amt">
        <span aria-hidden="true">+</span>
        <Amount value={toUsd(item.amount)} size="row" />
      </span>
      <span className="app-row-sub">
        {when(item.createdAt)}, <SiteLink href={`/r/${item.serial}`}>{item.serial}</SiteLink>
      </span>
      <span className="app-chip">Received</span>
    </li>
  );
}

const OPTIONS_MS = 30_000;

type MoneyOutState = Pick<CashoutOptions, "frozen" | "locked" | "moneyOutLockedUntil">;

/** Whether the account is frozen or its money-out lock is in force. A failed read shows nothing. */
function useCashoutState(): MoneyOutState | undefined {
  const [state, setState] = useState<MoneyOutState>();
  useEffect(() => {
    let stopped = false;
    const load = () =>
      api<CashoutOptions>("/cashout/options")
        .then((o) => {
          if (!stopped) setState({ frozen: o.frozen, locked: o.locked, moneyOutLockedUntil: o.moneyOutLockedUntil });
        })
        .catch(() => {});
    void load();
    const t = setInterval(() => void load(), OPTIONS_MS);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, []);
  return state;
}

const FREE: MoneyOutState = { frozen: false, locked: false, moneyOutLockedUntil: null };

export default function Home() {
  const { me, items, error, retry } = useAppActivity();
  const cashout = useCashoutState();
  const site = useLinkOrigin();
  const activityHeading = useRef<HTMLHeadingElement>(null);
  // Only a loaded account with no payment yet is gated: nothing is claimed while it loads.
  const opened = !firstPaymentGate(me, items);
  // By the payment's own row, not the balance, which can be read a moment before it: the card then goes in with the
  // row, under the arrive moment. Nothing here waits for the card.
  const offer = usePushCard(me?.username, !error && me !== undefined && (items?.some((i) => !isMoneyOut(i)) ?? false));
  const banner = moneyOutBanner(cashout ?? FREE, me?.paused);
  return (
    <Screen className="app-col is-list is-home">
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
        <div className="app-viewin homegrid">
          <div className="home-l">
            <MoneyOutNotice banner={banner} />
            <div className="home-greet">
              <h1>{me.displayName}</h1>
              <span>@{me.username}</span>
            </div>
            <div data-testid="balance" className="home-bal">
              <Amount value={toUsd(me.balance)} size="hero" />
            </div>
            <p className="home-sub">Your dollars</p>
            <div className="btns co-acts">
              <Link href="/share" className="stl-btn stl-btn-primary">
                Share link
              </Link>
              {opened && banner?.cashOut !== false ? (
                <Link href="/cash-out" className="stl-btn stl-btn-line">
                  Cash out
                </Link>
              ) : (
                <button type="button" className="stl-btn stl-btn-line" disabled>
                  Cash out
                </button>
              )}
              {opened && banner?.send !== false ? (
                <Link href="/send" className="stl-btn stl-btn-line">
                  Send
                </Link>
              ) : (
                <button type="button" className="stl-btn stl-btn-line" disabled>
                  Send
                </button>
              )}
            </div>
            {!opened ? <p className="small">Cash out and Send open after your first payment.</p> : banner ? <p className="small">{banner.note}</p> : null}
            {walletNotice(me.walletStatus) ? (
              <p className="small" data-testid="wallet-notice" aria-live="polite">
                {walletNotice(me.walletStatus)}
              </p>
            ) : null}

            <section className="linkcard" aria-label="Share your link">
              <h2 className="sect-h">Share your link</h2>
              <p className="lk">
                {linkText(site, "")}
                <span>{me.username}</span>
              </p>
              <p className="small">Anyone can pay you with it.</p>
              <div className="btns">
                <CopyButton text={linkUrl(site, me.username)} />
                <Link href="/requests/new" className="stl-btn stl-btn-line">
                  Ask for an amount
                </Link>
              </div>
            </section>
          </div>
          <section className="home-r" data-testid="activity" aria-label="Activity">
            {/* After the first payment. Focus goes to the heading below when it is put away. */}
            <PushCard card={offer} onGone={() => activityHeading.current?.focus()} />
            <div className="sect">
              <h2 ref={activityHeading} tabIndex={-1} className="sect-h">
                Activity
              </h2>
              <Link href="/requests" className="stl-btn stl-btn-quiet">
                Requests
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
          <p className="home-foot">
            <Link href="/settings" className="stl-btn stl-btn-quiet">
              Settings
            </Link>
          </p>
        </div>
      )}
    </Screen>
  );
}
