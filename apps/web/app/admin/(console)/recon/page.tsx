"use client";

import { formatUsd, heldOnResolve, NEEDS_SUDO, usd as asUsd, type AdminPage, type AdminSeverity, type ConfigView, type ReconCaseRow, type ReconCaseView, type ReconRunView } from "@settle/contracts";
import { Mark } from "@settle/ui";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { AdjustmentForm, initialAdjustment, type AdjustmentValue } from "../../../../components/admin/AdjustmentForm";
import { useAdmin } from "../../../../components/admin/AdminContext";
import { Chip } from "../../../../components/admin/Chip";
import { ConfirmInPlace } from "../../../../components/admin/ConfirmInPlace";
import { Drawer } from "../../../../components/admin/Drawer";
import { EmptyRow } from "../../../../components/admin/EmptyRow";
import { ErrorBanner } from "../../../../components/admin/ErrorBanner";
import { Kv, Timeline } from "../../../../components/admin/Kv";
import { Sev } from "../../../../components/admin/Sev";
import { Table, Th } from "../../../../components/admin/Table";
import { ApiError } from "../../../../lib/api";
import { adminApi, adminPost, query } from "../../../../lib/admin/api";
import { SEVERITY_LABEL } from "../../../../lib/admin/copy";
import { age, usd, watDateTime, watTime } from "../../../../lib/admin/format";
import {
  adjustmentCheck,
  adjustmentsOf,
  caseEventLine,
  caseTemplates,
  limitsOf,
  moveLimit,
  pendingAdjustment,
  reconKindLabel,
  runDuration,
  runResult,
  runState,
  specOf,
  type Template,
} from "../../../../lib/admin/recon";

const POLL_MS = 3_000;
type Sevs = "all" | AdminSeverity;
const SEVS: Sevs[] = ["all", "critical", "warn", "info"];
const OPEN_STATUSES = ["open", "escalated"] as const;

const RECON = {
  title: "Reconciliation",
  sub: "Every 15 minutes the ledger is checked against the chain: each wallet's balance, the fee wallet, reservations, payouts against the provider, and anything stuck. Nothing is corrected automatically.",
  runTitle: "Run reconciliation now?",
  runWhy: "Checks every wallet, the fee wallet, reservations and payouts now, as the scheduled run does. It starts within 30 seconds. Nothing is corrected automatically.",
  runPlaceholder: "Why now, for example: Checking after the provider incident, OPS-231",
  noFit: "No adjustment fits this kind of case. Resolve it with a note once you know why, or escalate.",
  cleared: (at: string) => `Cleared on its own at ${at}. Resolve it with a note once you know why.`,
  readOnly: "Read-only. Ask Operations to act on this.",
  /** After the waiting adjustment's serial. */
  pending: " is waiting for approval. Approve, reject or cancel it before proposing another adjustment or resolving the case.",
} as const;

const subject = (c: ReconCaseRow) => (c.userName ? `@${c.userName}` : c.kind === "fee_wallet" ? "Fee wallet" : c.subjectKey);
const money = (v: string | null, none: string) => (v === null ? <span className="muted">{none}</span> : usd(v));

type Open = "propose" | "move" | "resolve" | "escalate" | null;

/** One discrepancy (`reconDrawer` in the drawing): evidence, history and what can be done about it. */
function CaseDrawer({ serial, limits, onClose, onChanged }: { serial: string; limits: ReturnType<typeof limitsOf>; onClose: () => void; onChanged: () => void }) {
  const { toast } = useAdmin();
  const [c, setC] = useState<ReconCaseView | null>(null);
  const [missing, setMissing] = useState(false);
  const [open, setOpen] = useState<Open>(null);
  const [form, setForm] = useState<AdjustmentValue>(initialAdjustment([], null));

  const load = useCallback(() => {
    adminApi<ReconCaseView>(`/recon/cases/${encodeURIComponent(serial)}`).then(
      (v) => {
        setC(v);
        setMissing(false);
      },
      () => setMissing(true),
    );
  }, [serial]);
  useEffect(load, [load]);

  const templates = c ? caseTemplates(c) : [];
  const can = (p: ReconCaseView["actions"][number]) => !!c?.actions.includes(p);
  // One adjustment at a time: while one waits for approval, nothing else is proposed and the case stays open.
  const pending = c ? pendingAdjustment(c.events) : null;
  const canPropose = can("adjustments.propose") && templates.length > 0 && !pending;
  // Ruling #4: money in suspense is moved to the user from a surplus case, once someone knows whose it is, and
  // never more than the case holds in suspense.
  const held = c ? moveLimit(c) : null;
  const canMove = can("adjustments.propose") && held !== null && !pending;
  // Money held in suspense leaves by an adjustment, never by resolving with a note (the api refuses it).
  const heldNote = c?.suspenseHeld && BigInt(c.suspenseHeld) > 0n ? heldOnResolve(c.serial, formatUsd(asUsd(BigInt(c.suspenseHeld))), c.reversibleSurplus) : null;
  const canResolve = can("recon.resolve") && !pending && heldNote === null;
  const openForm = (which: "propose" | "move") => {
    if (!c) return;
    setForm(initialAdjustment(which === "move" ? ["suspense_to_user"] : templates, which === "move" ? held : c.amount));
    setOpen(open === which ? null : which);
  };

  const propose = async (reason: string, only: readonly Template[]) => {
    if (!c) return;
    const move = only.includes("suspense_to_user");
    const caseAmount = move ? held : c.amount;
    const checked = adjustmentCheck({ text: form.text, caseAmount, maxUsd: limits.maxUsd, typed: form.typed, ...(move ? { held } : {}) });
    if (!("amount" in checked)) throw new ApiError("VALIDATION", checked.error, 0);
    const t = only.includes(form.template) ? form.template : only[0];
    if (!t || t === "reverse") return;
    const spec = specOf(t, { username: c.userName, holderKey: c.subjectKey, amount: checked.amount });
    const done = await adminPost<{ serial: string }>("/adjustments", { spec, reason, reconCaseSerial: c.serial });
    setOpen(null);
    toast(`Adjustment ${done.serial} proposed`);
    load();
    onChanged();
  };
  const act = (path: "resolve" | "escalate", done: string) => async (reason: string) => {
    await adminPost(`/recon/cases/${encodeURIComponent(serial)}/${path}`, { reason });
    setOpen(null);
    toast(done);
    onChanged();
    if (path === "resolve") onClose();
    else load();
  };

  const title = c ? `${c.serial}, ${reconKindLabel(c.kind)}` : serial;
  const resolved = c?.status === "resolved";
  const buttons = c && !resolved
    ? [
        canPropose ? (
          <button key="p" type="button" className="btn sm btn-ink" onClick={() => openForm("propose")}>
            Propose adjustment
          </button>
        ) : null,
        canMove ? (
          <button key="m" type="button" className="btn sm btn-line" onClick={() => openForm("move")}>
            Move to user
          </button>
        ) : null,
        canResolve ? (
          <button key="r" type="button" className="btn sm btn-line" onClick={() => setOpen(open === "resolve" ? null : "resolve")}>
            Resolve with note
          </button>
        ) : null,
        can("recon.escalate") ? (
          <button key="e" type="button" className="btn sm btn-line" onClick={() => setOpen(open === "escalate" ? null : "escalate")}>
            Escalate
          </button>
        ) : null,
      ].filter((b) => b !== null)
    : [];
  const foot = c ? (
    buttons.length ? (
      <>{buttons}</>
    ) : resolved ? (
      <span className="small">
        Resolved{c.resolvedBy ? ` by ${c.resolvedBy}` : ""}
        {c.resolvedAt ? `, ${watDateTime(c.resolvedAt)}` : ""}.
      </span>
    ) : (
      <span className="small">{RECON.readOnly}</span>
    )
  ) : null;

  return (
    <Drawer open title={title} onClose={onClose} foot={foot}>
      {missing ? <p className="small">No discrepancy called {serial}. Check the link.</p> : null}
      {c ? (
        <>
          <div className="dseal">
            {c.userName ? <Mark seed={c.userName} size={56} framed /> : <span />}
            <div>
              <p>
                <Sev s={c.severity} />{" "}
                {c.status === "escalated" ? <Chip state="stuck" label="Escalated" /> : resolved ? <Chip state="settled" label="Resolved" /> : null}
              </p>
              <p style={{ fontSize: 20, fontWeight: 500, letterSpacing: "-.015em", marginTop: 4 }}>{reconKindLabel(c.kind)}</p>
              <p className="small">
                {c.serial}, {resolved ? `opened ${watDateTime(c.openedAt)}` : `open ${age(c.openedAt)}`}
              </p>
            </div>
          </div>
          {c.clearedAt && !resolved ? (
            <div className="ro" role="note">
              <p>{RECON.cleared(watDateTime(c.clearedAt))}</p>
            </div>
          ) : null}
          <div className="sect">
            <h2>Evidence</h2>
          </div>
          <dl className="kv kt">
            <Kv k={c.userName ? "User" : "Subject"}>
              {c.userName ? (
                <Link className="link" href={`/admin/users/${encodeURIComponent(c.userName)}`}>
                  @{c.userName}
                </Link>
              ) : (
                subject(c)
              )}
            </Kv>
            <Kv k="Ledger" num>
              {money(c.ledger, "Not compared")}
            </Kv>
            <Kv k="Chain" num>
              {money(c.chain, "Not compared")}
            </Kv>
            {c.suspenseHeld !== null && BigInt(c.suspenseHeld) > 0n ? (
              <Kv k="In suspense for this case" num>
                {usd(c.suspenseHeld)}
              </Kv>
            ) : null}
            <Kv k="Opened">{watDateTime(c.openedAt)}</Kv>
            {c.escalatedAt ? <Kv k="Escalated">{`${c.escalatedBy ?? ""}, ${watDateTime(c.escalatedAt)}`}</Kv> : null}
            {resolved && c.resolutionNote ? <Kv k="Resolution">{c.resolutionNote}</Kv> : null}
            <div className="tot">
              <dt>Amount</dt>
              <dd>{usd(c.amount)}</dd>
            </div>
          </dl>
          {adjustmentsOf(c.events).length ? (
            <>
              <div className="sect">
                <h2>Adjustments</h2>
              </div>
              <dl className="kv kt">
                {adjustmentsOf(c.events).map((a) => (
                  <Kv key={a.serial} k={<Link className="link" href={`/admin/ledger?adj=${encodeURIComponent(a.serial)}`}>{a.serial}</Link>}>
                    {a.state}
                  </Kv>
                ))}
              </dl>
            </>
          ) : null}
          {pending && !resolved ? (
            <div className="ro" role="note" style={{ marginTop: 16 }}>
              <p>
                <Link className="link" href={`/admin/ledger?adj=${encodeURIComponent(pending)}`}>
                  {pending}
                </Link>
                {RECON.pending}
              </p>
            </div>
          ) : null}
          {heldNote && !resolved && !pending && can("recon.resolve") ? (
            <div className="ro" role="note" style={{ marginTop: 16 }}>
              <p>{heldNote}</p>
            </div>
          ) : null}
          {!resolved && !pending && templates.length === 0 && !canMove ? (
            <p className="small" style={{ marginTop: 16 }}>
              {RECON.noFit}
            </p>
          ) : null}
          <div className="sect">
            <h2>History</h2>
            <span className="small">Every event, newest last</span>
          </div>
          <Timeline
            label="History"
            items={c.events.map((e) => {
              const l = caseEventLine(e);
              return { key: e.id, at: watDateTime(e.at), title: l.title, detail: l.detail, state: l.wait ? "wait" : "done" };
            })}
          />
          <div style={{ marginTop: 16 }}>
            <ConfirmInPlace
              open={open === "propose"}
              title={`Propose an adjustment for ${c.serial}`}
              why="It posts only after a different admin approves it. The journal entry is shown before you send it."
              extra={<AdjustmentForm templates={templates} subject={{ username: c.userName, holderKey: c.subjectKey }} caseAmount={c.amount} ownerAboveUsd={limits.ownerAboveUsd} maxUsd={limits.maxUsd} value={form} onChange={setForm} />}
              button="Propose adjustment"
              placeholder="Why this fixes the case, and the ticket if there is one"
              sudo={NEEDS_SUDO.has("adjustments.propose")}
              onConfirm={(r) => propose(r, templates)}
              onCancel={() => setOpen(null)}
            />
            <ConfirmInPlace
              open={open === "move"}
              title={`Move money to @${c.userName ?? ""}?`}
              why="The money in suspense is attributed to this user. It posts only after a different admin approves it, and the user is not told."
              extra={<AdjustmentForm templates={["suspense_to_user"]} subject={{ username: c.userName, holderKey: c.subjectKey }} caseAmount={held} held={held} ownerAboveUsd={limits.ownerAboveUsd} maxUsd={limits.maxUsd} value={form} onChange={setForm} />}
              button="Propose move"
              placeholder="Who it belongs to and how you know, with the ticket"
              sudo={NEEDS_SUDO.has("adjustments.propose")}
              onConfirm={(r) => propose(r, ["suspense_to_user"])}
              onCancel={() => setOpen(null)}
            />
            <ConfirmInPlace
              open={open === "resolve"}
              title={`Resolve ${c.serial} with a note?`}
              why="Closes the case without posting anything. Use it when the ledger is already right, or once you know why it cleared."
              button="Resolve"
              placeholder="What you found, for example: Duplicate webhook, ledger already correct"
              sudo={NEEDS_SUDO.has("recon.resolve")}
              onConfirm={act("resolve", "Resolved")}
              onCancel={() => setOpen(null)}
            />
            <ConfirmInPlace
              open={open === "escalate"}
              title={`Escalate ${c.serial}?`}
              why="Marks it for an Owner to take on, and pages the team if it is critical."
              button="Escalate"
              sudo={NEEDS_SUDO.has("recon.escalate")}
              onConfirm={act("escalate", "Escalated")}
              onCancel={() => setOpen(null)}
            />
          </div>
        </>
      ) : null}
    </Drawer>
  );
}

/** The latest finished run, step by step (`.run` in the drawing). */
function LastRun({ r }: { r: ReconRunView }) {
  const steps: Array<[string, string, string]> = [
    [r.startedAt ? watTime(r.startedAt) : "", "Started", r.trigger === "manual" ? "Run now" : "Scheduled"],
    ["", "Wallets read", `${r.walletsChecked.toLocaleString("en-US")} wallets and the fee wallet${r.walletsUnchecked ? `, ${r.walletsUnchecked.toLocaleString("en-US")} not read` : ""}`],
    ["", `Found ${r.found}`, r.opened ? `${r.opened} new ${r.opened === 1 ? "case" : "cases"}` : "No new cases"],
    [r.finishedAt ? watTime(r.finishedAt) : "", "Finished", runResult(r).label],
  ];
  return (
    <>
      <div className="sect" style={{ marginTop: 8 }}>
        <h2>Last run{r.label ? `, ${r.label}` : ""}</h2>
        <span className="small">{runDuration(r)}</span>
      </div>
      <ol className="run runp">
        {steps.map(([t, b, s]) => (
          <li key={b}>
            <time>{t || " "}</time>
            <b>{b}</b>
            <span>{s}</span>
          </li>
        ))}
      </ol>
    </>
  );
}

function Recon() {
  const router = useRouter();
  const params = useSearchParams();
  const selected = params.get("case");
  const { toast } = useAdmin();
  const [runs, setRuns] = useState<AdminPage<ReconRunView> | null>(null);
  const [rows, setRows] = useState<ReconCaseRow[] | null>(null);
  const [cursors, setCursors] = useState<Record<string, string | null>>({});
  const [canRun, setCanRun] = useState(false);
  const [sev, setSev] = useState<Sevs>("all");
  const [failed, setFailed] = useState(false);
  const [confirmRun, setConfirmRun] = useState(false);
  /** The run "Run now" asked for (or found already under way), until it finishes. */
  const [tracking, setTracking] = useState<string | null>(null);
  const [config, setConfig] = useState<ConfigView | null>(null);
  const generation = useRef(0);

  const loadRuns = useCallback(async (): Promise<AdminPage<ReconRunView> | null> => {
    const r = await adminApi<AdminPage<ReconRunView>>("/recon/runs").catch(() => null);
    if (r) {
      setRuns(r);
      setCanRun(r.actions.includes("recon.resolve"));
    }
    return r;
  }, []);

  const loadCases = useCallback(() => {
    generation.current += 1;
    Promise.all(OPEN_STATUSES.map((status) => adminApi<AdminPage<ReconCaseRow>>(`/recon/cases${query({ status })}`))).then(
      (pages) => {
        setRows(pages.flatMap((p) => p.items).sort((a, b) => b.openedAt.localeCompare(a.openedAt)));
        setCursors(Object.fromEntries(OPEN_STATUSES.map((s, i) => [s, pages[i]?.nextCursor ?? null])));
        setFailed(false);
      },
      () => setFailed(true),
    );
  }, []);

  const load = useCallback(() => {
    void loadRuns().then((r) => {
      // A run already under way when the page opens shows as in progress.
      const active = r?.items.find((x) => x.status === "running" || x.status === "requested");
      if (active) setTracking((t) => t ?? active.id);
    });
    loadCases();
  }, [loadRuns, loadCases]);
  useEffect(load, [load]);
  useEffect(() => {
    adminApi<ConfigView>("/config").then(setConfig, () => setConfig(null));
  }, []);

  // While a run is requested or running, read the runs every few seconds until it finishes.
  useEffect(() => {
    if (!tracking) return;
    let live = true;
    const t = setInterval(() => {
      void loadRuns().then((r) => {
        if (!live || !r || runState(r.items, tracking) !== "done") return;
        const run = r.items.find((x) => x.id === tracking);
        setTracking(null);
        toast(run ? `${run.label ?? "The run"} finished: ${runResult(run).label.toLowerCase()}` : "The run finished");
        loadCases();
      });
    }, POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [tracking, loadRuns, loadCases, toast]);

  const more = async () => {
    const asked = generation.current;
    const pages = await Promise.all(
      OPEN_STATUSES.filter((s) => cursors[s]).map(async (status) => [status, await adminApi<AdminPage<ReconCaseRow>>(`/recon/cases${query({ status, cursor: cursors[status] })}`)] as const),
    ).catch(() => null);
    if (asked !== generation.current) return;
    if (!pages) return setFailed(true);
    setRows((r) => [...(r ?? []), ...pages.flatMap(([, p]) => p.items)].sort((a, b) => b.openedAt.localeCompare(a.openedAt)));
    setCursors((c) => ({ ...c, ...Object.fromEntries(pages.map(([s, p]) => [s, p.nextCursor])) }));
  };

  const runNow = async (reason: string) => {
    try {
      const { runId } = await adminPost<{ runId: string }>("/recon/run", { reason });
      setTracking(runId);
      toast("Run requested");
    } catch (e) {
      // A run already requested or under way: show that one instead of an error.
      const runId = e instanceof ApiError && e.code === "RECON_RUNNING" ? e.detail?.["runId"] : undefined;
      if (!runId) throw e;
      setTracking(runId);
      toast("A reconciliation run is already under way. Showing that one.");
    }
    setConfirmRun(false);
  };

  const trackedRun = tracking ? runs?.items.find((r) => r.id === tracking) : undefined;
  const runLabel = !tracking ? "Run now" : trackedRun?.status === "running" ? `Running${trackedRun.label ? `, ${trackedRun.label}` : ""}` : "Run requested";
  const lastDone = runs?.items.find((r) => r.status !== "running" && r.status !== "requested");
  const counts: Record<Sevs, number> = { all: rows?.length ?? 0, critical: 0, warn: 0, info: 0 };
  for (const r of rows ?? []) counts[r.severity] += 1;
  const shown = (rows ?? []).filter((r) => sev === "all" || r.severity === sev);
  const openCase = (s: string) => router.replace(`/admin/recon?case=${encodeURIComponent(s)}`, { scroll: false });
  const closeCase = () => router.replace("/admin/recon", { scroll: false });

  return (
    <div className="view">
      {failed ? <ErrorBanner title="Couldn’t load reconciliation" body="Nothing has changed. Try again." onRetry={load} /> : null}
      <div className="ph">
        <div>
          <h1>{RECON.title}</h1>
          <p className="sub">{RECON.sub}</p>
        </div>
        {canRun ? (
          <div className="acts">
            <button type="button" className="btn sm btn-ink" disabled={!!tracking} onClick={() => setConfirmRun(!confirmRun)}>
              {runLabel}
            </button>
          </div>
        ) : null}
      </div>
      <ConfirmInPlace
        open={confirmRun}
        title={RECON.runTitle}
        why={RECON.runWhy}
        button="Run now"
        placeholder={RECON.runPlaceholder}
        sudo={NEEDS_SUDO.has("recon.resolve")}
        onConfirm={runNow}
        onCancel={() => setConfirmRun(false)}
      />
      {lastDone ? <LastRun r={lastDone} /> : null}

      <div className="sect">
        <h2>Open cases</h2>
        <div className="tabs" role="group" aria-label="Severity">
          {SEVS.map((s) => (
            <button key={s} type="button" aria-pressed={sev === s} onClick={() => setSev(s)}>
              {s === "all" ? "All" : SEVERITY_LABEL[s]}
              <span className="c">{counts[s]}</span>
            </button>
          ))}
        </div>
      </div>
      <Table
        free
        label="Open cases"
        head={
          <>
            <Th>Severity</Th>
            <Th>ID</Th>
            <Th>Kind</Th>
            <Th>Subject</Th>
            <Th right>Amount</Th>
            <Th className="hide-s">Age</Th>
            <Th>State</Th>
          </>
        }
      >
        {rows === null ? null : shown.length ? (
          shown.map((d) => (
            <tr
              key={d.serial}
              data-href={`/admin/recon?case=${d.serial}`}
              className={selected === d.serial ? "is-sel" : undefined}
              onClick={(e) => {
                if (!(e.target as HTMLElement).closest("a")) openCase(d.serial);
              }}
            >
              <td>
                <Sev s={d.severity} />
              </td>
              <td>
                <Link href={`/admin/recon?case=${encodeURIComponent(d.serial)}`} scroll={false}>
                  {d.serial}
                </Link>
              </td>
              <td>{reconKindLabel(d.kind)}</td>
              <td>
                {d.userName ? (
                  <span className="who">
                    <Mark seed={d.userName} size={24} framed />
                    <span>@{d.userName}</span>
                  </span>
                ) : (
                  <span className="ink2">{subject(d)}</span>
                )}
              </td>
              <td className="num">{usd(d.amount)}</td>
              <td className="ink2 hide-s">{age(d.openedAt)}</td>
              <td>
                {d.status === "escalated" ? (
                  <Chip state="stuck" label="Escalated" />
                ) : d.clearedAt ? (
                  <span className="act">Cleared on its own, {watTime(d.clearedAt)}</span>
                ) : (
                  <span className="act">Open</span>
                )}
              </td>
            </tr>
          ))
        ) : (
          <EmptyRow cols={7} title={`Nothing open${sev !== "all" ? ` at ${sev}` : ""}`} body="The ledger matches the chain for every wallet read in the last run." />
        )}
      </Table>
      {Object.values(cursors).some(Boolean) ? (
        <div className="more">
          <button type="button" className="btn sm btn-line" onClick={() => void more()}>
            Show more
          </button>
        </div>
      ) : null}

      <div className="sect">
        <h2>Runs</h2>
        <span className="small">The last 48</span>
      </div>
      <Table
        free
        label="Runs"
        head={
          <>
            <Th>Run</Th>
            <Th>Started</Th>
            <Th className="hide-s">Trigger</Th>
            <Th right>Duration</Th>
            <Th right>Wallets read</Th>
            <Th right>Cases found</Th>
            <Th>Result</Th>
          </>
        }
      >
        {runs === null ? null : runs.items.length ? (
          runs.items.map((r) => {
            const res = runResult(r);
            return (
              <tr key={r.id}>
                <td>{r.label ?? "Requested"}</td>
                <td className="ink2">{r.startedAt ? watDateTime(r.startedAt) : ""}</td>
                <td className="ink2 hide-s">{r.trigger === "manual" ? "Run now" : "Scheduled"}</td>
                <td className="num">{runDuration(r)}</td>
                <td className="num">{r.walletsChecked.toLocaleString("en-US")}</td>
                <td className="num">{r.found}</td>
                <td>
                  <Chip state={res.state} label={res.label} />
                </td>
              </tr>
            );
          })
        ) : (
          <EmptyRow cols={7} title="No runs yet" body="The first scheduled run starts at the next quarter hour." />
        )}
      </Table>
      {selected ? <CaseDrawer key={selected} serial={selected} limits={limitsOf(config)} onClose={closeCase} onChanged={loadCases} /> : null}
    </div>
  );
}

/** Reconciliation (`vRecon` in the drawing): "Run now", the last run, open cases by severity and the runs. `?case=` opens one. */
export default function ReconPage() {
  return (
    <Suspense fallback={null}>
      <Recon />
    </Suspense>
  );
}
