"use client";

import { NEEDS_SUDO, type AdjustmentView, type AdminPage, type JournalEntryView, type JournalLegs, type JournalRow } from "@settle/contracts";
import { Mark } from "@settle/ui";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { mayDo, useAdmin } from "../../../../components/admin/AdminContext";
import { BigAmt } from "../../../../components/admin/BigAmt";
import { Chip } from "../../../../components/admin/Chip";
import { ConfirmInPlace } from "../../../../components/admin/ConfirmInPlace";
import { Drawer } from "../../../../components/admin/Drawer";
import { EmptyRow } from "../../../../components/admin/EmptyRow";
import { ErrorBanner } from "../../../../components/admin/ErrorBanner";
import { Kv, Timeline } from "../../../../components/admin/Kv";
import { Table, Th } from "../../../../components/admin/Table";
import { adminApi, adminPost, query } from "../../../../lib/admin/api";
import { usd, watDateTime, watTime } from "../../../../lib/admin/format";
import { ADJ, legLines, namedLegs, reverseOffered, templateLabel } from "../../../../lib/admin/recon";

const TABS = ["all", "deposit", "cashout", "transfer", "refund", "fee", "adjustment"] as const;
type Tab = (typeof TABS)[number];
const TAB_LABEL: Record<Tab, string> = { all: "All", deposit: "Deposit", cashout: "Cash-out", transfer: "Transfer", refund: "Refund", fee: "Fee", adjustment: "Adjustment" };
const RANGES = { today: "Today", "7d": "Last 7 days", "30d": "Last 30 days", any: "Any date" } as const;
type Range = keyof typeof RANGES;
const DAY = 86_400_000;
const LAGOS = 3_600_000;
/** How many pages of adjustments a deep link searches before it says the adjustment is not there. */
const ADJ_PAGES = 5;

/** Where a range starts: Lagos midnight today, or 7 or 30 days before it; no start for any date. */
function fromOf(r: Range, now = Date.now()): string | undefined {
  if (r === "any") return undefined;
  const midnight = Math.floor((now + LAGOS) / DAY) * DAY - LAGOS;
  return new Date(midnight - (r === "today" ? 0 : r === "7d" ? 6 : 29) * DAY).toISOString();
}

/** Every leg of an entry, debits first (`legsHtml` in the drawing). */
function Legs({ legs }: { legs: JournalLegs }) {
  return (
    <span className="legs">
      {legLines(legs).map((l) => (
        <span key={`${l.side}${l.account}`} style={{ display: "contents" }}>
          <i>{l.side}</i>
          <span>{l.account}</span>
        </span>
      ))}
    </span>
  );
}

function TemplateCell({ t }: { t: string }) {
  return (
    <span className="two">
      <span style={{ fontSize: 13.5, color: "var(--ink)" }}>{templateLabel(t)}</span>
      <span>{t}</span>
    </span>
  );
}

/** A balanced journal: each account's debit or credit, and the totals. */
function Journal({ rows, total }: { rows: Array<{ account: string; debit: string | null; credit: string | null }>; total: string }) {
  return (
    <table className="journal">
      <thead>
        <tr>
          <th>Account</th>
          <th className="num">Debit</th>
          <th className="num">Credit</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={`${r.account}${i}`}>
            <td>{r.account}</td>
            <td className="num">{r.debit ? usd(r.debit) : ""}</td>
            <td className="num">{r.credit ? usd(r.credit) : ""}</td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr>
          <td>Total</td>
          <td className="num">{usd(total)}</td>
          <td className="num">{usd(total)}</td>
        </tr>
      </tfoot>
    </table>
  );
}

/** One journal entry (`ledgerDrawer` in the drawing): what it was, every posting, and what happened around it. */
function EntryDrawer({ entryId, onClose }: { entryId: string; onClose: () => void }) {
  const [e, setE] = useState<JournalEntryView | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    adminApi<JournalEntryView>(`/journal/${encodeURIComponent(entryId)}`).then(setE, () => setMissing(true));
  }, [entryId]);
  const nonZero = (v: string) => (v === "0" ? null : v);
  return (
    <Drawer open title={`Payment ${e?.serial ?? e?.label ?? ""}`.trim()} onClose={onClose}>
      {missing ? <p className="small">No money movement with that id. Check the link.</p> : null}
      {e ? (
        <>
          <div className="dseal">
            <Mark seed={e.serial ?? e.entryId} size={88} />
            <div>
              {e.serial ? <p className="sn">{e.serial}</p> : null}
              <p className="fig">
                <BigAmt micros={e.amount} />
              </p>
              <Chip state="settled" label={e.label} />
            </div>
          </div>
          <dl className="kv kt">
            <Kv k="Type">{e.label}</Kv>
            {e.userName ? (
              <Kv k="User">
                <Link className="link" href={`/admin/users/${encodeURIComponent(e.userName)}`}>
                  @{e.userName}
                </Link>
              </Kv>
            ) : null}
            <Kv k="Provider ref">{e.providerRef ?? <span className="muted">Internal</span>}</Kv>
            <Kv k="Posted">{watDateTime(e.at)} WAT</Kv>
            {e.cause["adjustmentId"] && e.kind === "adjustment" ? <Kv k="Template">{templateLabel(e.cause["template"] ?? "")}</Kv> : null}
          </dl>
          <div className="sect">
            <h2>Journal</h2>
            <span className="small">Balanced</span>
          </div>
          <Journal rows={e.postings.map((p) => ({ account: p.accountKey, debit: nonZero(p.debit), credit: nonZero(p.credit) }))} total={e.amount} />
          {e.timeline.length ? (
            <>
              <div className="sect">
                <h2>Timeline</h2>
                <span className="small">WAT</span>
              </div>
              <Timeline label="Timeline" items={e.timeline.map((t, i) => ({ key: String(i), at: watDateTime(t.at), title: t.label, detail: t.detail }))} />
            </>
          ) : null}
        </>
      ) : null}
    </Drawer>
  );
}

type AdjOpen = "approve" | "reject" | "cancel" | "reverse" | null;

/** One adjustment (`adjDrawer` in the drawing): the entry it posts, who proposed it, and approve, reject, cancel or reverse. */
function AdjustmentDrawer({ a, onClose, onChanged, onOpen }: { a: AdjustmentView; onClose: () => void; onChanged: () => void; onOpen: (serial: string) => void }) {
  const { me, toast } = useAdmin();
  const [open, setOpen] = useState<AdjOpen>(null);
  const proposed = a.status === "proposed";
  const canApprove = proposed && a.actions.includes("adjustments.approve");
  const canCancel = proposed && a.mine && a.actions.includes("adjustments.propose");
  // Ruling #4: an approved adjustment has no row action for it; anyone who may propose may propose its reversal.
  // A reversal its case would refuse (what the case holds in suspense) is not offered: the drawer says why.
  const canReverse = reverseOffered(a) && mayDo(me, "adjustments.propose");
  const toggle = (o: AdjOpen) => setOpen(open === o ? null : o);
  const decide = (path: "approve" | "reject" | "cancel", done: string) => async (reason: string) => {
    await adminPost(`/adjustments/${encodeURIComponent(a.serial)}/${path}`, { reason });
    setOpen(null);
    toast(done);
    onChanged();
    onClose();
  };
  const reverse = async (reason: string) => {
    const done = await adminPost<{ serial: string }>("/adjustments", { spec: { template: "reverse", of: a.serial }, reason });
    setOpen(null);
    toast(`Reversal ${done.serial} proposed`);
    onChanged();
    onOpen(done.serial);
  };
  const st =
    a.status === "proposed" ? <Chip state="pending" label="Waiting for approval" /> : a.status === "approved" ? <Chip state="settled" label="Approved and posted" /> : a.status === "rejected" ? <Chip state="failed" label="Rejected" /> : <Chip state="pending" label="Cancelled" />;
  // Each leg with its own posting's amount, debits first, the user's account named as the preview names it.
  const named = (account: string) => namedLegs({ debits: [account], credits: [] }, a.userName).debits[0] ?? account;
  const debits = a.postings.filter((p) => BigInt(p.amount) > 0n);
  const credits = a.postings.filter((p) => BigInt(p.amount) < 0n);
  const rows = [
    ...debits.map((p) => ({ account: named(p.account), debit: p.amount, credit: null })),
    ...credits.map((p) => ({ account: named(p.account), debit: null, credit: (-BigInt(p.amount)).toString() })),
  ];

  const buttons: ReactNode[] = [];
  if (canApprove) {
    buttons.push(
      <button key="a" type="button" className="btn sm btn-ink" onClick={() => toggle("approve")}>
        Approve
      </button>,
      <button key="r" type="button" className="btn sm btn-line" onClick={() => toggle("reject")}>
        Reject
      </button>,
    );
  }
  if (canCancel) {
    buttons.push(
      <button key="c" type="button" className="btn sm btn-line" onClick={() => toggle("cancel")}>
        Cancel proposal
      </button>,
    );
  }
  if (canReverse) {
    buttons.push(
      <button key="v" type="button" className="btn sm btn-line" onClick={() => toggle("reverse")}>
        Reverse
      </button>,
    );
  }
  let foot: ReactNode = buttons.length ? <>{buttons}</> : null;
  if (!foot && proposed && !a.mine) {
    foot = <span className="small">{!mayDo(me, "adjustments.approve") ? "Read-only. Ask Operations to act on this." : a.needsOwner && me.role !== "owner" ? "Only an Owner can approve this." : "Another admin approves it."}</span>;
  }

  return (
    <Drawer open title={`Adjustment ${a.serial}`} onClose={onClose} foot={foot}>
      <div className="dseal" style={{ gridTemplateColumns: "1fr" }}>
        <div>
          <p className="sn">{a.serial}</p>
          <p className="fig">
            <BigAmt micros={a.amount} />
          </p>
          {st}
        </div>
      </div>
      {proposed && a.mine ? (
        <div className="ro" role="note">
          <p>{ADJ.mine}</p>
        </div>
      ) : null}
      {a.status === "approved" && a.liveReversal ? (
        <div className="ro" role="note">
          <p>{ADJ.reversedBy(a.liveReversal)}</p>
        </div>
      ) : a.status === "approved" && a.reverseBlocked ? (
        <div className="ro" role="note">
          <p>{a.reverseBlocked}</p>
        </div>
      ) : null}
      {proposed && a.needsOwner ? (
        <div className="ro" role="note">
          <p>{ADJ.needsOwner}</p>
        </div>
      ) : null}
      <dl className="kv kt">
        <Kv k="Template">{templateLabel(a.template)}</Kv>
        {a.caseSerial ? (
          <Kv k="Case">
            <Link className="link" href={`/admin/recon?case=${encodeURIComponent(a.caseSerial)}`}>
              {a.caseSerial}
            </Link>
          </Kv>
        ) : null}
        <Kv k={a.userName ? "User" : "Account"}>
          {a.userName ? (
            <Link className="link" href={`/admin/users/${encodeURIComponent(a.userName)}`}>
              @{a.userName}
            </Link>
          ) : (
            "Settle"
          )}
        </Kv>
        <Kv k="Proposed by">{`${a.proposedBy}, ${watDateTime(a.proposedAt)}`}</Kv>
        <Kv k="Reason">{a.reason}</Kv>
        {a.decidedAt ? <Kv k={a.status === "rejected" ? "Rejected by" : a.status === "cancelled" ? "Cancelled by" : "Approved by"}>{`${a.decidedBy ?? "System"}, ${watDateTime(a.decidedAt)}`}</Kv> : null}
        {a.note ? <Kv k="Decision note">{a.note}</Kv> : null}
      </dl>
      <div className="sect">
        <h2>Journal</h2>
        <span className="small">{a.status === "approved" ? "Posted, balanced" : "Preview, nothing posted yet"}</span>
      </div>
      <Journal rows={rows} total={a.amount} />
      <p className="small" style={{ marginTop: 8 }}>
        {ADJ.notTold}
      </p>
      <div style={{ marginTop: 16 }}>
        <ConfirmInPlace
          open={open === "approve"}
          title={`Approve ${a.serial}?`}
          why="Posts the entry shown above, balanced. The case it belongs to resolves with it."
          button="Approve"
          placeholder="What you checked, for example: Matches the provider record"
          sudo={NEEDS_SUDO.has("adjustments.approve")}
          onConfirm={decide("approve", "Approved and posted")}
          onCancel={() => setOpen(null)}
        />
        <ConfirmInPlace
          open={open === "reject"}
          title={`Reject ${a.serial}?`}
          why={`Nothing is posted. ${a.proposedBy.split(" ")[0] ?? ""} sees your reason, and the case stays open.`}
          button="Reject"
          placeholder="Why it is wrong, so the next proposal is better"
          sudo={NEEDS_SUDO.has("adjustments.approve")}
          onConfirm={decide("reject", "Rejected")}
          onCancel={() => setOpen(null)}
        />
        <ConfirmInPlace
          open={open === "cancel"}
          title={`Cancel your proposal ${a.serial}?`}
          why="Nothing is posted. The case stays open."
          button="Cancel proposal"
          sudo={NEEDS_SUDO.has("adjustments.propose")}
          onConfirm={decide("cancel", "Proposal cancelled")}
          onCancel={() => setOpen(null)}
        />
        <ConfirmInPlace
          open={open === "reverse"}
          title={`Reverse ${a.serial}?`}
          why={`This proposes an entry that undoes it, leg for leg. A different admin approves it before it posts, and the user is not told.${a.template === "credit_user" || a.template === "suspense_to_user" ? " It is refused if it would take their balance below zero." : ""}`}
          button="Propose reversal"
          placeholder="Why it needs undoing, with the ticket"
          sudo={NEEDS_SUDO.has("adjustments.propose")}
          onConfirm={reverse}
          onCancel={() => setOpen(null)}
        />
      </div>
    </Drawer>
  );
}

function AdjustmentRows({ list }: { list: AdjustmentView[] }) {
  return (
    <>
      {list.map((a) => (
        <tr key={a.serial}>
          <td>
            <Link className="sn" href={`/admin/ledger?adj=${encodeURIComponent(a.serial)}`} scroll={false}>
              {a.serial}
            </Link>
          </td>
          <td>{a.proposedBy}</td>
          <td>
            <TemplateCell t={a.template} />
          </td>
          <td className="num">{usd(a.amount)}</td>
          <td>
            <Legs legs={namedLegs(a.legs, a.userName)} />
          </td>
          <td className="trunc ink2" title={a.reason}>
            {a.reason}
          </td>
          <td className="ink2">{watDateTime(a.proposedAt)}</td>
          <td className="act">{a.needsOwner ? "Needs an Owner" : "Owner or Operations"}</td>
        </tr>
      ))}
    </>
  );
}

function Ledger() {
  const router = useRouter();
  const params = useSearchParams();
  const entry = params.get("entry");
  const adj = params.get("adj")?.trim().toUpperCase() ?? null;
  const [waiting, setWaiting] = useState<AdjustmentView[] | null>(null);
  const [decided, setDecided] = useState<AdjustmentView[] | null>(null);
  const [rows, setRows] = useState<JournalRow[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("all");
  const [range, setRange] = useState<Range>("7d");
  /** What failed to load, by source: one loading fine never hides another's failure. */
  const [failed, setFailed] = useState<{ adjustments: boolean; journal: boolean }>({ adjustments: false, journal: false });
  const fail = (k: "adjustments" | "journal", v: boolean) => setFailed((f) => (f[k] === v ? f : { ...f, [k]: v }));
  const [decidedNext, setDecidedNext] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  /** The adjustment a deep link names, when it is not on the first pages shown. */
  const [linked, setLinked] = useState<AdjustmentView | null | "missing">(null);
  const generation = useRef(0);

  const path = useCallback((cursor?: string) => `/journal${query({ kind: tab === "all" ? undefined : tab, from: fromOf(range), cursor })}`, [tab, range]);

  const loadAdjustments = useCallback(() => {
    Promise.all([adminApi<AdminPage<AdjustmentView>>(`/adjustments${query({ status: "proposed" })}`), adminApi<AdminPage<AdjustmentView>>("/adjustments")]).then(
      ([w, all]) => {
        setWaiting(w.items);
        setDecided(all.items.filter((a) => a.status !== "proposed"));
        setDecidedNext(all.nextCursor);
        fail("adjustments", false);
      },
      () => fail("adjustments", true),
    );
  }, []);
  useEffect(loadAdjustments, [loadAdjustments, tick]);

  useEffect(() => {
    generation.current += 1;
    let live = true;
    adminApi<AdminPage<JournalRow>>(path()).then(
      (p) => {
        if (!live) return;
        setRows(p.items);
        setNext(p.nextCursor);
        fail("journal", false);
      },
      () => live && fail("journal", true),
    );
    return () => {
      live = false;
    };
  }, [path, tick]);

  const known = adj ? [...(waiting ?? []), ...(decided ?? [])].find((a) => a.serial === adj) : undefined;
  // A deep link to an adjustment beyond the first page: look further, a few pages.
  useEffect(() => {
    setLinked(null);
    if (!adj || known || waiting === null) return;
    let live = true;
    void (async () => {
      let cursor: string | null | undefined;
      for (let i = 0; i < ADJ_PAGES && cursor !== null; i++) {
        const p = await adminApi<AdminPage<AdjustmentView>>(`/adjustments${query({ cursor })}`).catch(() => null);
        if (!p) break;
        const hit = p.items.find((a) => a.serial === adj);
        if (hit) return live && setLinked(hit);
        cursor = p.nextCursor;
      }
      if (live) setLinked("missing");
    })();
    return () => {
      live = false;
    };
  }, [adj, known, waiting]);

  const more = async () => {
    if (!next) return;
    const asked = generation.current;
    const p = await adminApi<AdminPage<JournalRow>>(path(next)).catch(() => null);
    if (asked !== generation.current) return;
    if (!p) return fail("journal", true);
    setRows((r) => [...(r ?? []), ...p.items]);
    setNext(p.nextCursor);
  };
  const moreDecided = async () => {
    if (!decidedNext) return;
    const p = await adminApi<AdminPage<AdjustmentView>>(`/adjustments${query({ cursor: decidedNext })}`).catch(() => null);
    if (!p) return fail("adjustments", true);
    setDecided((d) => [...(d ?? []), ...p.items.filter((a) => a.status !== "proposed")]);
    setDecidedNext(p.nextCursor);
  };

  const close = () => router.replace("/admin/ledger", { scroll: false });
  const openAdj = (serial: string) => router.replace(`/admin/ledger?adj=${encodeURIComponent(serial)}`, { scroll: false });
  const shownAdj = known ?? (linked && linked !== "missing" ? linked : undefined);

  return (
    <div className="view">
      {failed.adjustments || failed.journal ? <ErrorBanner title="Couldn’t load money movements" body="Nothing has changed. Try again." onRetry={() => setTick((n) => n + 1)} /> : null}
      <div className="ph">
        <div>
          <h1>Money movements</h1>
          <p className="sub">Every money event as a balanced journal entry. Debits equal credits on every row; nothing is ever edited, only reversed.</p>
        </div>
      </div>

      <div className="sect" style={{ marginTop: 8 }}>
        <h2>Adjustments waiting for approval</h2>
        <span className="small">One admin proposes, a different admin approves</span>
      </div>
      <Table
        free
        label="Adjustments waiting for approval"
        head={
          <>
            <Th>Adjustment</Th>
            <Th>Maker</Th>
            <Th>Template</Th>
            <Th right>Amount</Th>
            <Th>Journal legs</Th>
            <Th>Reason</Th>
            <Th>Proposed</Th>
            <Th>Approval</Th>
          </>
        }
      >
        {waiting === null ? null : waiting.length ? (
          <AdjustmentRows list={waiting} />
        ) : (
          <EmptyRow cols={8} title="No adjustments waiting" body="Adjustments show here from the moment someone proposes one until a different admin approves or rejects it." />
        )}
      </Table>

      <div className="sect">
        <h2>Decided adjustments</h2>
        <span className="small">Approved ones can be reversed</span>
      </div>
      <Table
        free
        label="Decided adjustments"
        head={
          <>
            <Th>Adjustment</Th>
            <Th>Template</Th>
            <Th right>Amount</Th>
            <Th>For</Th>
            <Th>Decision</Th>
            <Th>When</Th>
            <Th>Note</Th>
          </>
        }
      >
        {decided === null ? null : decided.length ? (
          decided.map((a) => (
            <tr key={a.serial}>
              <td>
                <Link className="sn" href={`/admin/ledger?adj=${encodeURIComponent(a.serial)}`} scroll={false}>
                  {a.serial}
                </Link>
              </td>
              <td>
                <TemplateCell t={a.template} />
              </td>
              <td className="num">{usd(a.amount)}</td>
              <td>{a.userName ? `@${a.userName}` : <span className="ink2">Settle</span>}</td>
              <td>
                {a.status === "approved" ? (
                  <Chip state="settled" label={`Approved by ${a.decidedBy ?? ""}`} />
                ) : a.status === "rejected" ? (
                  <Chip state="failed" label={`Rejected by ${a.decidedBy ?? ""}`} />
                ) : (
                  <Chip state="pending" label={a.decidedBy === "System" ? "Expired" : "Cancelled"} />
                )}
              </td>
              <td className="ink2">{a.decidedAt ? watDateTime(a.decidedAt) : ""}</td>
              <td className="trunc ink2" title={a.note ?? ""}>
                {a.note ?? ""}
              </td>
            </tr>
          ))
        ) : (
          <EmptyRow cols={7} title="Nothing decided yet" body="Approved, rejected and cancelled adjustments show here." />
        )}
      </Table>
      {decidedNext ? (
        <div className="more">
          <button type="button" className="btn sm btn-line" aria-label="Show more decided adjustments" onClick={() => void moreDecided()}>
            Show more
          </button>
        </div>
      ) : null}

      <div className="sect">
        <h2>All money movements</h2>
      </div>
      <div className="tools">
        <div className="tabs" role="group" aria-label="Type">
          {TABS.map((t) => (
            <button key={t} type="button" aria-pressed={tab === t} onClick={() => setTab(t)}>
              {TAB_LABEL[t]}
            </button>
          ))}
        </div>
        <span className="sel">
          <label className="sr" htmlFor="ldt">
            Date
          </label>
          <select id="ldt" value={range} onChange={(e) => setRange(e.target.value as Range)}>
            {(Object.keys(RANGES) as Range[]).map((r) => (
              <option key={r} value={r}>
                {RANGES[r]}
              </option>
            ))}
          </select>
        </span>
        <span className="count">{rows ? `${rows.length}${next ? "+" : ""} entries, all balanced` : ""}</span>
      </div>
      <Table
        label="All money movements"
        head={
          <>
            <Th>Payment</Th>
            <Th>Time</Th>
            <Th>Type</Th>
            <Th>Journal legs</Th>
            <Th right>Amount</Th>
            <Th className="hide-s">Provider ref</Th>
          </>
        }
      >
        {rows === null ? null : rows.length ? (
          rows.map((r) => (
            <tr key={r.entryId} className={entry === r.entryId ? "is-sel" : undefined}>
              <td>
                <span className="who">
                  <Mark seed={r.serial ?? r.entryId} size={24} />
                  <Link className="sn" href={`/admin/ledger?entry=${encodeURIComponent(r.entryId)}`} scroll={false}>
                    {r.serial ?? r.label}
                  </Link>
                </span>
              </td>
              <td className="ink2">{watTime(r.at)}</td>
              <td>{r.label}</td>
              <td>
                <Legs legs={r.legs} />
              </td>
              <td className="num">{usd(r.amount)}</td>
              <td className="ink2 hide-s">{r.providerRef ?? <span className="muted">Internal</span>}</td>
            </tr>
          ))
        ) : (
          <EmptyRow
            cols={6}
            title="No money movements match"
            body="Nothing of this type in the selected dates. Widen the date range or clear the filters."
            action={
              <button
                type="button"
                className="btn sm btn-line"
                onClick={() => {
                  setTab("all");
                  setRange("any");
                }}
              >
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

      {entry ? <EntryDrawer key={entry} entryId={entry} onClose={close} /> : null}
      {adj && shownAdj ? <AdjustmentDrawer key={`${shownAdj.serial}${shownAdj.status}`} a={shownAdj} onClose={close} onChanged={() => setTick((n) => n + 1)} onOpen={openAdj} /> : null}
      {adj && linked === "missing" ? (
        <Drawer open title={`Adjustment ${adj}`} onClose={close}>
          <p className="small">No adjustment called {adj}. Check the link.</p>
        </Drawer>
      ) : null}
    </div>
  );
}

/** Money movements (`vLedger` in the drawing): adjustments waiting and decided, then every journal entry. `?entry=` and `?adj=` open one. */
export default function LedgerPage() {
  return (
    <Suspense fallback={null}>
      <Ledger />
    </Suspense>
  );
}
