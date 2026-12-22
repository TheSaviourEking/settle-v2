"use client";

import { Amount, Mark, Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { CopyButton } from "../../../components/CopyButton";
import { useLinkOrigin } from "../../../components/Origins";
import { TopBar } from "../../../components/TopBar";
import { api, ApiError } from "../../../lib/api";
import { linkUrl } from "../../../lib/config";
import { REQUESTS } from "../../../lib/copy";
import { toUsd } from "../../../lib/money";
import { forYouPayHref, requestChip, requestWho, type ForYouRequest, type SentRequest } from "../../../lib/requests";
import { firstName } from "../../../lib/send";

const day = (iso: string): string => new Date(iso).toLocaleDateString([], { day: "numeric", month: "short" });

/** Under the name: what it was for, and until when a waiting one can be paid. */
function sentSub(r: SentRequest): string {
  const what = r.note ?? "Request";
  if (r.status === "paid" && r.paidAt) return `${what}, paid ${day(r.paidAt)}`;
  if (r.status === "waiting" && r.expiresAt) return `${what}, until ${day(r.expiresAt)}`;
  return what;
}

function SentRow({ r, username, onClose }: { r: SentRequest; username: string; onClose: (id: string) => void }) {
  const chip = requestChip(r.status);
  const site = useLinkOrigin();
  return (
    <li className="app-row req-row" data-testid="sent-request">
      {r.requestedFrom ? (
        <Mark seed={r.requestedFrom.username} size={34} />
      ) : (
        <span className="app-pmk" aria-hidden="true">
          $
        </span>
      )}
      <span className="app-row-who">{requestWho(r.requestedFrom)}</span>
      <span className="app-row-amt">
        <Amount value={toUsd(r.amount)} size="row" />
      </span>
      <span className="app-row-sub">{sentSub(r)}</span>
      <span className={`app-chip chip-${chip.toLowerCase()}`}>{chip}</span>
      {/* A link anyone can pay can be copied again or closed while it waits. */}
      {r.status === "waiting" && !r.requestedFrom && r.slug ? (
        <div className="req-acts">
          <CopyButton text={linkUrl(site, username, r.slug)} className="stl-btn stl-btn-quiet" />
          <button type="button" className="stl-btn stl-btn-quiet" onClick={() => onClose(r.id)}>
            Close
          </button>
        </div>
      ) : null}
    </li>
  );
}

function ForYouRow({ r, setAside, onNotNow }: { r: ForYouRequest; setAside: boolean; onNotNow: (id: string) => void }) {
  if (setAside) {
    return (
      <li className="app-row req-row">
        <p className="req-aside" role="status">
          {REQUESTS.notNow(firstName(r.from.displayName), r.display)}
        </p>
      </li>
    );
  }
  return (
    <li className="app-row req-row" data-testid="for-you-request">
      <Mark seed={r.from.username} size={34} />
      <span className="app-row-who">{r.from.displayName}</span>
      <span className="app-row-amt">
        <Amount value={toUsd(r.amount)} size="row" />
      </span>
      <span className="app-row-sub">{r.expiresAt ? `${r.note ?? "Request"}, until ${day(r.expiresAt)}` : (r.note ?? "Request")}</span>
      <div className="req-acts">
        <Link href={forYouPayHref(r)} className="stl-btn stl-btn-line">
          Pay
        </Link>
        <button type="button" className="stl-btn stl-btn-quiet" onClick={() => onNotNow(r.id)}>
          Not now
        </button>
      </div>
    </li>
  );
}

/** Requests: the ones you sent, with their status, and the ones people on Settle sent you. */
export default function Requests() {
  const router = useRouter();
  const [username, setUsername] = useState<string>();
  const [sent, setSent] = useState<SentRequest[]>();
  const [forYou, setForYou] = useState<ForYouRequest[]>();
  const [aside, setAside] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string>();

  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
      else setError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
    },
    [router],
  );

  useEffect(() => {
    Promise.all([api<{ username: string }>("/me"), api<{ sent: SentRequest[]; forYou: ForYouRequest[] }>("/requests")])
      .then(([me, r]) => {
        setUsername(me.username);
        setSent(r.sent);
        setForYou(r.forYou);
      })
      .catch(fail);
  }, [fail]);

  async function close(id: string) {
    setError(undefined);
    try {
      await api(`/links/${id}/close`, { method: "POST" });
      setSent((prev) => prev?.map((r) => (r.id === id ? { ...r, status: "closed" } : r)));
    } catch (e) {
      fail(e);
    }
  }

  async function notNow(id: string) {
    setError(undefined);
    try {
      await api(`/requests/${id}/dismiss`, { method: "POST" });
      setAside((prev) => new Set(prev).add(id));
    } catch (e) {
      fail(e);
    }
  }

  return (
    <Screen className="app-col is-list">
      <TopBar back="/home" />
      <div className="app-viewin">
        <div className="flowhead">
          <h1>Requests</h1>
          <Link href="/requests/new" className="stl-btn stl-btn-quiet">
            New request
          </Link>
        </div>
        {error ? (
          <p role="alert" className="app-warn">
            {error}
          </p>
        ) : null}
        {!sent || !forYou || !username ? (
          error ? null : <p aria-live="polite">Loading</p>
        ) : (
          <>
            <section aria-labelledby="req-sent">
              <div className="sect">
                <h2 className="sect-h" id="req-sent">
                  Sent
                </h2>
              </div>
              {sent.length === 0 ? (
                <p className="small">Nothing asked for yet. A request you make shows here until it's paid.</p>
              ) : (
                <ul className="app-list">
                  {sent.map((r) => (
                    <SentRow key={r.id} r={r} username={username} onClose={(id) => void close(id)} />
                  ))}
                </ul>
              )}
            </section>
            <section aria-labelledby="req-for">
              <div className="sect">
                <h2 className="sect-h" id="req-for">
                  For you
                </h2>
              </div>
              {forYou.length === 0 ? (
                <p className="small">No one on Settle is asking you for money right now.</p>
              ) : (
                <ul className="app-list">
                  {forYou.map((r) => (
                    <ForYouRow key={r.id} r={r} setAside={aside.has(r.id)} onNotNow={(id) => void notNow(id)} />
                  ))}
                </ul>
              )}
            </section>
            <p className="small req-small">{REQUESTS.small}</p>
          </>
        )}
      </div>
    </Screen>
  );
}
