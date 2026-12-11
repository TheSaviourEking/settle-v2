"use client";

import type { AdminPage, AdminUserRow, AdminUserStatus } from "@settle/contracts";
import { Mark } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Chip } from "../../../../components/admin/Chip";
import { EmptyRow } from "../../../../components/admin/EmptyRow";
import { ErrorBanner } from "../../../../components/admin/ErrorBanner";
import { Table, Th } from "../../../../components/admin/Table";
import { adminApi, query } from "../../../../lib/admin/api";
import { usd, watDate } from "../../../../lib/admin/format";

type Status = "all" | AdminUserStatus;
const STATUS_LABEL: Record<Status, string> = { all: "All", active: "Active", frozen: "Frozen" };

/** Everyone with a Settle account (`vUsers` in the drawing): newest first, 50 a page. */
export default function Users() {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<Status>("all");
  const [rows, setRows] = useState<AdminUserRow[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(0);
  /** Bumped whenever the filter changes: a "Show more" answer for an older filter is dropped. */
  const generation = useRef(0);

  const path = (cursor?: string) => `/users${query({ q: q.trim().replace(/^@/, ""), status: status === "all" ? undefined : status, cursor })}`;

  useEffect(() => {
    generation.current += 1;
    let live = true;
    const t = setTimeout(() => {
      adminApi<AdminPage<AdminUserRow>>(path()).then(
        (p) => {
          if (!live) return;
          setRows(p.items);
          setNext(p.nextCursor);
          setFailed(false);
        },
        () => live && setFailed(true),
      );
    }, 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, status, tick]);

  const more = async () => {
    if (!next) return;
    const asked = generation.current;
    const p = await adminApi<AdminPage<AdminUserRow>>(path(next)).catch(() => null);
    if (asked !== generation.current) return;
    if (!p) return setFailed(true);
    setRows((r) => [...(r ?? []), ...p.items]);
    setNext(p.nextCursor);
  };
  const clear = () => {
    setQ("");
    setStatus("all");
  };
  const open = (u: string) => router.push(`/admin/users/${encodeURIComponent(u)}`);

  return (
    <div className="view">
      {failed ? <ErrorBanner title="Couldn’t load users" body="Nothing has changed. Try again." onRetry={() => setTick((n) => n + 1)} /> : null}
      <div className="ph">
        <div>
          <h1>Users</h1>
          <p className="sub">Everyone with a Settle account. Balances are derived from the ledger.</p>
        </div>
      </div>
      <div className="tools">
        <label className="sr" htmlFor="uq">
          Filter users
        </label>
        <input className="in" id="uq" placeholder="Name or @username" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 220 }} />
        <div className="tabs" role="group" aria-label="Status">
          {(Object.keys(STATUS_LABEL) as Status[]).map((s) => (
            <button key={s} type="button" aria-pressed={status === s} onClick={() => setStatus(s)}>
              {STATUS_LABEL[s]}
            </button>
          ))}
        </div>
        <span className="count">{rows ? `${rows.length}${next ? "+" : ""} shown` : ""}</span>
      </div>
      <Table
        label="Users"
        head={
          <>
            <th scope="col" style={{ width: 44 }}>
              <span className="sr">Mark</span>
            </th>
            <Th>Name</Th>
            <Th>Username</Th>
            <Th className="hide-s">Tier</Th>
            <Th>Status</Th>
            <Th right>Balance</Th>
            <Th className="hide-s">Joined</Th>
          </>
        }
      >
        {rows === null ? null : rows.length ? (
          rows.map((u) => (
            <tr
              key={u.username}
              data-href={`/admin/users/${u.username}`}
              // The name is the link (keyboard and screen readers); a click anywhere else on the row goes there too.
              onClick={(e) => {
                if (!(e.target as HTMLElement).closest("a")) open(u.username);
              }}
            >
              <td>
                <Mark seed={u.username} size={28} framed />
              </td>
              <td>
                <Link href={`/admin/users/${encodeURIComponent(u.username)}`} style={{ fontWeight: 450 }}>
                  {u.name}
                </Link>
              </td>
              <td className="ink2">@{u.username}</td>
              <td className="ink2 hide-s">Tier {u.tier}</td>
              <td>
                <Chip state={u.status} label={STATUS_LABEL[u.status]} />
              </td>
              <td className="num">{usd(u.balance)}</td>
              <td className="ink2 hide-s">{watDate(u.joinedAt)}</td>
            </tr>
          ))
        ) : (
          <EmptyRow
            cols={7}
            title={`No users match “${q.trim() || "these filters"}”`}
            body={`${status !== "all" ? `Showing ${status} users only. ` : ""}Search covers names and usernames. Try fewer letters, or clear the filters.`}
            action={
              <button type="button" className="btn sm btn-line" onClick={clear}>
                Clear filters
              </button>
            }
          />
        )}
      </Table>
      {next ? (
        <div className="more">
          <button type="button" className="btn sm btn-line" onClick={() => void more()}>
            Show more
          </button>
        </div>
      ) : null}
    </div>
  );
}
