"use client";

import { Amount, Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { CopyButton } from "../../../components/CopyButton";
import { TopBar } from "../../../components/TopBar";
import { api, ApiError } from "../../../lib/api";
import { linkText, linkUrl } from "../../../lib/config";
import { toUsd } from "../../../lib/money";

interface LinkRow {
  id: string;
  slug: string;
  amount: string | null;
  note: string | null;
  expiresAt: string | null;
  status: "open" | "paid" | "closed";
}

const STATUS = { open: "Open", paid: "Paid", closed: "Closed" } as const;

export default function Links() {
  const router = useRouter();
  const [username, setUsername] = useState<string>();
  const [links, setLinks] = useState<LinkRow[]>();
  const [error, setError] = useState<string>();

  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
      else setError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
    },
    [router],
  );

  useEffect(() => {
    Promise.all([api<{ username: string }>("/me"), api<{ links: LinkRow[] }>("/links")])
      .then(([me, r]) => {
        setUsername(me.username);
        setLinks(r.links);
      })
      .catch(fail);
  }, [fail]);

  async function close(id: string) {
    setError(undefined);
    try {
      await api(`/links/${id}/close`, { method: "POST" });
      setLinks((prev) => prev?.map((l) => (l.id === id ? { ...l, status: "closed" } : l)));
    } catch (e) {
      fail(e);
    }
  }

  return (
    <Screen className="app-col">
      <TopBar back="/home" />
      <div className="app-viewin">
        <div className="flowhead">
          <h1>Links</h1>
          <Link href="/links/new" className="stl-btn stl-btn-quiet">
            New link
          </Link>
        </div>
        {error ? (
          <p role="alert" className="app-warn">
            {error}
          </p>
        ) : null}
        {!links || !username ? (
          error ? null : <p aria-live="polite">Loading</p>
        ) : links.length === 0 ? (
          <p className="small">No links yet. Add an amount and a note to turn your link into an invoice.</p>
        ) : (
          <ul className="app-list">
            {links.map((l) => (
              <li key={l.id} className="lnk" data-testid="link-row">
                <p className="lnk-url">{linkText(username, l.slug)}</p>
                <p className="lnk-meta">
                  {l.amount === null ? "Any amount" : <Amount value={toUsd(l.amount)} size="row" />}
                  {l.note ? <span>{l.note}</span> : null}
                </p>
                <p className="lnk-meta">
                  <span>{STATUS[l.status]}</span>
                  <span>{l.expiresAt ? `Expires ${new Date(l.expiresAt).toLocaleDateString([], { day: "numeric", month: "short" })}` : "No expiry"}</span>
                </p>
                {l.status === "open" ? (
                  <div className="btns">
                    <CopyButton text={linkUrl(username, l.slug)} />
                    <button type="button" className="stl-btn stl-btn-line" onClick={() => void close(l.id)}>
                      Close
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Screen>
  );
}
