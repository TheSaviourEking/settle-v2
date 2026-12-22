"use client";

import { ADMIN_ROLE_LABELS, type AdminPage, type AuditRowView, type TeamMemberView } from "@settle/contracts";
import { Fragment, useEffect, useRef, useState } from "react";
import { EmptyRow } from "../../../../components/admin/EmptyRow";
import { ErrorBanner } from "../../../../components/admin/ErrorBanner";
import { Table, Th } from "../../../../components/admin/Table";
import { adminApi, query } from "../../../../lib/admin/api";
import { whoText } from "../../../../lib/admin/copy";
import { watDateTime } from "../../../../lib/admin/format";

/** The areas, in the order the api lists them. */
const AREAS = { USR: "Users", REC: "Reconciliation", FEE: "Fees and limits", FLG: "Feature flags", TEAM: "Team", CASE: "Compliance cases", PII: "Personal data" } as const;
type Area = keyof typeof AREAS;

/** Who, in full: the admin, their role and how they signed in; the command line and its operator; or the system. */
function whoFull(r: AuditRowView): string {
  const w = r.who;
  if ("system" in w) return "System";
  if ("cli" in w) return `Command line, ${w.cli}`;
  return `${w.name}, ${ADMIN_ROLE_LABELS[w.role]}${r.auth?.startsWith("passkey") ? ", signed in with a passkey" : ""}`;
}

/** The audit log (`vAudit` in the drawing): every admin action, newest first. Append-only. */
export default function Audit() {
  const [q, setQ] = useState("");
  const [by, setBy] = useState("");
  const [area, setArea] = useState<Area | "all">("all");
  const [rows, setRows] = useState<AuditRowView[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [team, setTeam] = useState<TeamMemberView[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(0);
  const generation = useRef(0);

  const path = (cursor?: string) => `/audit${query({ q: q.trim(), by, category: area === "all" ? undefined : area, cursor })}`;

  useEffect(() => {
    adminApi<AdminPage<TeamMemberView>>("/team").then(
      (p) => setTeam(p.items.filter((m) => m.status !== "invited")),
      () => undefined,
    );
  }, []);

  useEffect(() => {
    generation.current += 1;
    let live = true;
    const t = setTimeout(() => {
      adminApi<AdminPage<AuditRowView>>(path()).then(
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
  }, [q, by, area, tick]);

  const more = async () => {
    if (!next) return;
    const asked = generation.current;
    const p = await adminApi<AdminPage<AuditRowView>>(path(next)).catch(() => null);
    if (asked !== generation.current) return;
    if (!p) return setFailed(true);
    setRows((r) => [...(r ?? []), ...p.items]);
    setNext(p.nextCursor);
  };
  const clear = () => {
    setQ("");
    setBy("");
    setArea("all");
  };
  const toggle = (id: string) => setOpen((o) => (o === id ? null : id));

  return (
    <div className="view">
      {failed ? <ErrorBanner title="Couldn’t load the audit log" body="Nothing has changed. Try again." onRetry={() => setTick((n) => n + 1)} /> : null}
      <div className="ph">
        <div>
          <h1>Audit log</h1>
          <p className="sub">Every admin action, with who, what changed and why. Append-only; entries can’t be edited or deleted, including by Owners.</p>
        </div>
      </div>
      <div className="tools">
        <label className="sr" htmlFor="aq">
          Search the audit log
        </label>
        <input className="in" id="aq" placeholder="Target, reason or ID" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 220 }} />
        <span className="sel">
          <label className="sr" htmlFor="aby">
            Who
          </label>
          <select id="aby" value={by} onChange={(e) => setBy(e.target.value)}>
            <option value="">Anyone</option>
            {team.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
            <option value="cli">Command line</option>
          </select>
        </span>
        <div className="tabs" role="group" aria-label="Area">
          <button type="button" aria-pressed={area === "all"} onClick={() => setArea("all")}>
            All
          </button>
          {(Object.keys(AREAS) as Area[]).map((a) => (
            <button key={a} type="button" aria-pressed={area === a} onClick={() => setArea(a)}>
              {AREAS[a]}
            </button>
          ))}
        </div>
        <span className="count" id="acount">
          {rows ? `${rows.length}${next ? "+" : ""} entries` : ""}
        </span>
      </div>
      <Table
        label="Audit log"
        head={
          <>
            <Th>When</Th>
            <Th>Who</Th>
            <Th>Action</Th>
            <Th>Target</Th>
            <Th>Change</Th>
            <Th>Reason</Th>
            <Th>ID</Th>
          </>
        }
      >
        {rows === null ? null : rows.length ? (
          rows.map((r) => (
            <Fragment key={r.id}>
              <tr
                tabIndex={0}
                aria-expanded={open === r.id}
                style={{ cursor: "pointer" }}
                onClick={() => toggle(r.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    toggle(r.id);
                  }
                }}
              >
                <td className="ink2">{watDateTime(r.at)}</td>
                <td>{whoText(r.who)}</td>
                <td>{r.action}</td>
                <td>{r.target}</td>
                <td className="diff">
                  {r.before ? (
                    <>
                      <s>{r.before}</s>
                      <span className="ar">→</span>
                    </>
                  ) : null}
                  {r.after ?? ""}
                </td>
                <td className="ink2 trunc">{r.reason ?? ""}</td>
                <td className="ink2" title={r.id}>
                  {r.id.slice(0, 8)}
                </td>
              </tr>
              {open === r.id ? (
                <tr className="exp">
                  <td colSpan={7}>
                    <div className="ba" style={{ margin: 0, maxWidth: 880 }}>
                      <div>
                        <h4>Before</h4>
                        <p>{r.before ?? <span className="muted">Nothing</span>}</p>
                      </div>
                      <div>
                        <h4>After</h4>
                        <p>{r.after ?? <span className="muted">Nothing</span>}</p>
                      </div>
                    </div>
                    <dl className="kv left" style={{ maxWidth: 880, gridTemplateColumns: "160px minmax(0,1fr)" }}>
                      <div>
                        <dt>Reason</dt>
                        <dd>{r.reason ?? "–"}</dd>
                      </div>
                      <div>
                        <dt>Who</dt>
                        <dd>{whoFull(r)}</dd>
                      </div>
                      <div>
                        <dt>Request</dt>
                        <dd>{r.requestId ?? "–"}</dd>
                      </div>
                    </dl>
                  </td>
                </tr>
              ) : null}
            </Fragment>
          ))
        ) : (
          <EmptyRow
            cols={7}
            title="No entries match"
            body="Try another person or area, or search by ID."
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
