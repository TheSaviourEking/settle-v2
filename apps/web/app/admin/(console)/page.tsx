"use client";

import type { AdminSeverity, OverviewAttention, OverviewView } from "@settle/contracts";
import { Mark } from "@settle/ui";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { BigAmt } from "../../../components/admin/BigAmt";
import { Chip } from "../../../components/admin/Chip";
import { EmptyRow } from "../../../components/admin/EmptyRow";
import { ErrorBanner } from "../../../components/admin/ErrorBanner";
import { Sev } from "../../../components/admin/Sev";
import { Table, Th } from "../../../components/admin/Table";
import { adminApi } from "../../../lib/admin/api";
import { ATTENTION_LABEL, ATTENTION_NEXT, loopLabel } from "../../../lib/admin/copy";
import { age, nowLabel, usd, watTime } from "../../../lib/admin/format";

const REFRESH_MS = 30_000;
const SEVERITIES: AdminSeverity[] = ["critical", "warn", "info"];

function Kpi({ title, children, label }: { title: string; children: React.ReactNode; label: string }) {
  return (
    <div className="kpi">
      <h3>{title}</h3>
      <div className="fig">{children}</div>
      <p className="lbl">{label}</p>
    </div>
  );
}

/** Ledger against chain, from the latest finished reconciliation run. */
function Held({ held, now }: { held: NonNullable<OverviewView["held"]>; now: Date }) {
  const diff = held.ledger !== null && held.chain !== null ? (BigInt(held.chain) - BigInt(held.ledger)).toString() : null;
  return (
    <>
      <div className="held">
        <span className="k">Held for users, from the ledger</span>
        <span className="k">On the chain, total</span>
        <span className="k">Difference</span>
        <span className="v">{held.ledger === null ? "—" : <BigAmt micros={held.ledger} />}</span>
        <span className="v">{held.chain === null ? "—" : <BigAmt micros={held.chain} />}</span>
        <span className="v">{diff === null ? "—" : <BigAmt micros={diff} />}</span>
      </div>
      <p className="small">
        {diff === null ? "The last run read no totals." : diff === "0" ? "The two match." : `In total the two are ${usd(diff.replace("-", ""))} apart. Open cases show it per wallet.`}{" "}
        {held.walletsUnchecked > 0 ? `${held.walletsUnchecked} wallets weren't checked in this run. ` : ""}
        As of {watTime(held.asOf)}, {age(held.asOf, now)} ago.
      </p>
    </>
  );
}

function AttentionRow({ a, now }: { a: OverviewAttention; now: Date }) {
  return (
    <tr>
      <td>
        <span className="who">
          <Mark seed={a.ref} size={24} />
          <span className="sn">{a.ref}</span>
        </span>
      </td>
      <td>{a.userName ? <Link href={`/admin/users/${encodeURIComponent(a.userName)}`}>@{a.userName}</Link> : <span className="muted">—</span>}</td>
      <td className="num">{a.amount === null ? "" : usd(a.amount)}</td>
      <td>{a.kind === "failed_refund_pending" ? <Chip state="failed" label={ATTENTION_LABEL[a.kind]} /> : <Chip state="stuck" label="Stuck" />}</td>
      <td>{age(a.since, now)}</td>
      <td className="act">{ATTENTION_NEXT[a.kind]}</td>
    </tr>
  );
}

/** The overview (`vOverview` in the drawing): today's figures, money held against the chain, open cases, loop health. */
export default function Overview() {
  const [view, setView] = useState<OverviewView | null>(null);
  const [at, setAt] = useState<Date>(() => new Date());
  const [failed, setFailed] = useState(false);

  const load = useCallback(() => {
    adminApi<OverviewView>("/overview").then(
      (v) => {
        setView(v);
        setAt(new Date());
        setFailed(false);
      },
      () => setFailed(true),
    );
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);

  const cashouts = view?.attention.filter((a) => a.kind === "stuck_payout" || a.kind === "failed_refund_pending") ?? [];
  const waiting = view?.attention.filter((a) => a.kind === "adjustment_waiting") ?? [];
  const dead = view?.attention.filter((a) => a.kind === "dead_letter") ?? [];
  /** The earliest `since` of the rows, whatever order the API sent them in. */
  const oldest = (xs: OverviewAttention[]) => {
    const first = xs.reduce<string | null>((min, x) => (min === null || new Date(x.since) < new Date(min) ? x.since : min), null);
    return first ? `oldest ${age(first, at)}` : "";
  };

  return (
    <div className="view">
      {failed ? <ErrorBanner title="Couldn’t load the overview" body={view ? `The figures below are from ${watTime(at)}. Nothing has moved.` : "Nothing has moved. Try again."} onRetry={load} /> : null}
      <div className="ph">
        <div>
          <h1>Overview</h1>
          <p className="sub">{nowLabel(at)}. Refreshes every 30 seconds.</p>
        </div>
        <div className="acts">
          <Link className="btn sm btn-line" href="/admin/recon">
            Open reconciliation
          </Link>
        </div>
      </div>
      {view ? (
        <>
          <div className="kpis">
            <Kpi title="Users" label={`+${view.users.today.toLocaleString("en-US")} signed up today`}>
              {view.users.total.toLocaleString("en-US")}
            </Kpi>
            <Kpi title="Money in" label="Today">
              <BigAmt micros={view.moneyInToday} />
            </Kpi>
            <Kpi title="Cashed out" label="Today">
              <BigAmt micros={view.cashedOutToday} />
            </Kpi>
            <Kpi title="Fee revenue" label="Today">
              <BigAmt micros={view.feesToday} />
            </Kpi>
          </div>
          <div className="grid2">
            <section>
              <div className="sect">
                <h2>Money held, ledger against chain</h2>
                <span className="small">{view.held ? `Last run ${watTime(view.held.asOf)}${view.held.runLabel ? `, ${view.held.runLabel}` : ""}` : "No run yet"}</span>
              </div>
              {view.held ? <Held held={view.held} now={at} /> : <p className="small">Reconciliation hasn&apos;t finished a run yet.</p>}
              <p className="small" style={{ marginTop: 8 }}>
                Asset conversion balance: {usd(view.assetConversion)}.
              </p>
            </section>
            <section>
              <div className="sect">
                <h2>Open cases</h2>
                <Link className="small link" href="/admin/recon">
                  All {view.recon.critical + view.recon.warn + view.recon.info}
                </Link>
              </div>
              <div className="sevlist">
                {SEVERITIES.map((s) => (
                  <Link key={s} className="row" href={`/admin/recon?severity=${s}`}>
                    <span>
                      <Sev s={s} />
                    </span>
                    <span className="small">{view.recon.oldest[s] ? `oldest ${age(view.recon.oldest[s], at)}` : ""}</span>
                    <span className="n">{view.recon[s]}</span>
                  </Link>
                ))}
              </div>
              <div className="sect">
                <h2>Needs attention</h2>
              </div>
              <div className="sevlist">
                <Link className="row" href="/admin/ledger">
                  <span>Adjustments waiting</span>
                  <span className="small">{oldest(waiting)}</span>
                  <span className="n">{waiting.length}</span>
                </Link>
                <div className="row">
                  <span>Dead letters</span>
                  <span className="small">outbox messages that ran out of retries{dead.length ? `, ${oldest(dead)}` : ""}</span>
                  <span className="n">{dead.length}</span>
                </div>
              </div>
              <div className="sect">
                <h2>Provider health</h2>
                <span className="small">From the worker loops</span>
              </div>
              <div className="health">
                {view.loops.map((l) => (
                  <div className="row" key={l.name}>
                    <span>
                      <b>
                        {loopLabel(l.name)}: {l.ok ? "up" : "late"}, {l.lastAt ? `last pass ${age(l.lastAt, at)} ago` : "no pass yet"}
                      </b>
                    </span>
                    <Chip state={l.ok ? "ok" : "stuck"} label={l.ok ? "Up" : "Late"} />
                  </div>
                ))}
              </div>
            </section>
          </div>
          <div className="sect">
            <h2>Cash-outs to check</h2>
            <span className="small">Stuck cash-outs, and failed cash-outs with a refund pending</span>
          </div>
          <Table free head={<><Th>Payment</Th><Th>User</Th><Th right>Amount</Th><Th>State</Th><Th>Age</Th><Th>Next step</Th></>}>
            {cashouts.length ? cashouts.map((a) => <AttentionRow key={`${a.kind}${a.ref}`} a={a} now={at} />) : <EmptyRow cols={6} title="Nothing to check" body="No cash-out is stuck and no refund is pending." />}
          </Table>
        </>
      ) : null}
    </div>
  );
}
