"use client";

import { NEEDS_SUDO, type AdminPage, type ComplianceCaseRow, type ComplianceCaseView } from "@settle/contracts";
import { Mark } from "@settle/ui";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useAdmin } from "../../../../components/admin/AdminContext";
import { Chip } from "../../../../components/admin/Chip";
import { ConfirmInPlace } from "../../../../components/admin/ConfirmInPlace";
import { Drawer } from "../../../../components/admin/Drawer";
import { EmptyRow } from "../../../../components/admin/EmptyRow";
import { ErrorBanner } from "../../../../components/admin/ErrorBanner";
import { Kv } from "../../../../components/admin/Kv";
import { Table, Th } from "../../../../components/admin/Table";
import { adminApi, adminPost, query } from "../../../../lib/admin/api";
import { watDateTime } from "../../../../lib/admin/format";
import { caseKindLabel, chainRefused, changeIdsOf, REVIEW_KINDS } from "../../../../lib/admin/recon";

const CASES = {
  title: "Compliance cases",
  sub: "Checks that need a person, large receipts, and accounts frozen after “It wasn't me”. Nothing is refused for a large receipt; a case only asks someone to look.",
  refused: "Unfreeze needs a clean chain check. The owner presses their links, newest first, and you check again. Or an Owner confirms contacts after calling them.",
  confirmLead: "Call the owner on the snapshot you keep. Each snapshot is the contacts the account had before that change.",
  ownerOnly: "Only an Owner confirms contacts.",
  readOnly: "Read-only. Ask Operations to act on this.",
} as const;

/** A short form of a case or change id for tables and titles: the first 8 characters. */
const short = (id: string): string => id.slice(0, 8);
const ROUTE: Record<string, string> = { identity: "identity", document: "a photo of their ID" };

type Open = "approve" | "reject" | "close" | "unfreeze" | `release:${string}` | `restore:${string}` | "keep" | null;

/** One compliance case (`caseDrawer` in the drawing): what it is about, and the decision it needs. */
function CaseDrawer({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const { toast } = useAdmin();
  const [c, setC] = useState<ComplianceCaseView | null>(null);
  const [missing, setMissing] = useState(false);
  const [open, setOpen] = useState<Open>(null);

  const load = useCallback(() => {
    adminApi<ComplianceCaseView>(`/cases/${encodeURIComponent(id)}`).then(setC, () => setMissing(true));
  }, [id]);
  useEffect(load, [load]);

  if (!c) {
    return (
      <Drawer open title="Compliance case" onClose={onClose}>
        {missing ? <p className="small">No case with that id. Check the link.</p> : null}
      </Drawer>
    );
  }

  const can = (p: ComplianceCaseView["actions"][number]) => c.actions.includes(p);
  const isOpen = c.status === "open";
  const notMe = c.kind === "not_me";
  const review = REVIEW_KINDS.has(c.kind);
  const lines = c.chainLines ?? [];
  const refused = notMe && chainRefused(lines);
  const changes = changeIdsOf(lines);
  const user = `@${c.userName}`;
  const toggle = (o: Open) => setOpen(open === o ? null : o);
  const done = (msg: string, close = true) => {
    setOpen(null);
    toast(msg);
    onChanged();
    if (close) onClose();
    else load();
  };
  const users = `/users/${encodeURIComponent(c.userName)}`;

  const buttons: ReactNode[] = [];
  if (isOpen && notMe && can("users.unfreeze")) {
    buttons.push(
      <button key="u" type="button" className="btn sm btn-ink" disabled={refused} {...(refused ? { title: "The chain check is not clean" } : {})} onClick={() => toggle("unfreeze")}>
        Unfreeze
      </button>,
    );
  }
  if (isOpen && !notMe && !review && can("cases.decide")) {
    buttons.push(
      <button key="c" type="button" className="btn sm btn-line" onClick={() => toggle("close")}>
        Close
      </button>,
    );
  }
  const foot = buttons.length ? (
    <>{buttons}</>
  ) : isOpen ? (
    review && can("cases.decide") ? null : <span className="small">{CASES.readOnly}</span>
  ) : (
    <span className="small">
      Closed{c.closedBy ? ` by ${c.closedBy}` : ""}
      {c.closedAt ? `, ${watDateTime(c.closedAt)}` : ""}.
    </span>
  );

  return (
    <Drawer open title={`${caseKindLabel(c.kind)}, ${user}`} onClose={onClose} foot={foot}>
      <div className="dseal">
        <Mark seed={c.userName} size={56} framed />
        <div>
          <p>{isOpen ? <Chip state="pending" label="Open" /> : <Chip state="settled" label="Closed" />}</p>
          <p style={{ fontSize: 20, fontWeight: 500, letterSpacing: "-.015em", marginTop: 4 }}>{caseKindLabel(c.kind)}</p>
          <p className="small">
            {short(c.id)}, opened {watDateTime(c.openedAt)}
          </p>
        </div>
      </div>
      <dl className="kv kt">
        <Kv k="User">
          <Link className="link" href={`/admin${users}`}>
            {user}
          </Link>
        </Kv>
        <Kv k="Subject">{c.subjectId}</Kv>
        {c.note ? <Kv k="Note">{c.note}</Kv> : null}
      </dl>
      {c.documentEvidence?.length ? (
        <>
          <div className="sect">
            <h2>Evidence</h2>
            <span className="small">Masked</span>
          </div>
          <p className="lines" role="group" aria-label="Evidence">
            {c.documentEvidence.join("\n")}
          </p>
        </>
      ) : null}

      {notMe ? (
        <>
          <div className="sect">
            <h2>Chain check</h2>
            <span className="small">Contacts are masked</span>
          </div>
          <p className="lines" role="group" aria-label="Chain check">
            {lines.length ? lines.join("\n") : "No recovery changes on this account."}
          </p>
          {refused && isOpen ? (
            <div className="ro" role="note" style={{ marginTop: 12 }}>
              <p>{CASES.refused}</p>
            </div>
          ) : null}
          {c.heldRecoveries?.length ? (
            <>
              <div className="sect">
                <h2>Held recoveries</h2>
              </div>
              <dl className="kv kt">
                {c.heldRecoveries.map((h) => (
                  <Kv key={h.id} k={`${short(h.id)}, since ${watDateTime(h.since)}, via ${ROUTE[h.route] ?? h.route}`}>
                    {isOpen && can("cases.decide") ? (
                      <button type="button" className="btn sm btn-line" onClick={() => toggle(`release:${h.id}`)}>
                        Release
                      </button>
                    ) : null}
                  </Kv>
                ))}
              </dl>
            </>
          ) : null}
          {isOpen ? (
            <>
              <div className="sect">
                <h2>Confirm contacts</h2>
                <span className="small">Owner only</span>
              </div>
              {can("contacts.confirm") ? (
                <>
                  <p className="small" style={{ marginBottom: 8 }}>
                    {CASES.confirmLead}
                  </p>
                  <dl className="kv kt">
                    {changes.map((chg) => (
                      <Kv key={chg} k={`Before change ${short(chg)}`}>
                        <button type="button" className="btn sm btn-line" aria-label={`Restore the contacts from before change ${short(chg)}`} onClick={() => toggle(`restore:${chg}`)}>
                          Restore these contacts
                        </button>
                      </Kv>
                    ))}
                    <Kv k="Current">
                      <button type="button" className="btn sm btn-line" onClick={() => toggle("keep")}>
                        Keep current contacts
                      </button>
                    </Kv>
                  </dl>
                </>
              ) : (
                <p className="small">{CASES.ownerOnly}</p>
              )}
            </>
          ) : null}
        </>
      ) : null}

      {review && isOpen && can("cases.decide") ? (
        <>
          <div className="sect">
            <h2>Decide</h2>
            <span className="small">One decision closes the case</span>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="btn sm btn-ink" onClick={() => toggle("approve")}>
              Approve
            </button>
            <button type="button" className="btn sm btn-line" onClick={() => toggle("reject")}>
              Reject
            </button>
          </div>
        </>
      ) : null}

      <div style={{ marginTop: 16 }}>
        <ConfirmInPlace
          open={open === "approve"}
          title={`Approve ${user}'s check?`}
          why="The check passes and their tier is raised. The case closes."
          button="Approve"
          placeholder="What you checked"
          sudo={NEEDS_SUDO.has("cases.decide")}
          onConfirm={async (reason) => {
            await adminPost(`/cases/${encodeURIComponent(c.id)}/decide`, { checkId: c.subjectId, decision: "approve", reason });
            done("Approved");
          }}
          onCancel={() => setOpen(null)}
        />
        <ConfirmInPlace
          open={open === "reject"}
          title={`Reject ${user}'s check?`}
          why="The check fails and their tier stays where it is. The case closes."
          button="Reject"
          placeholder="Why it fails"
          sudo={NEEDS_SUDO.has("cases.decide")}
          onConfirm={async (reason) => {
            await adminPost(`/cases/${encodeURIComponent(c.id)}/decide`, { checkId: c.subjectId, decision: "reject", reason });
            done("Rejected");
          }}
          onCancel={() => setOpen(null)}
        />
        <ConfirmInPlace
          open={open === "close"}
          title={`Close this case?`}
          why={c.kind === "receive_over_threshold" ? "Nothing was refused. Closing records that you looked." : "Closes the case without a decision. Use it when nothing more is needed."}
          button="Close case"
          placeholder="What you found"
          sudo={NEEDS_SUDO.has("cases.decide")}
          onConfirm={async (reason) => {
            await adminPost(`/cases/${encodeURIComponent(c.id)}/close`, { reason });
            done("Case closed");
          }}
          onCancel={() => setOpen(null)}
        />
        <ConfirmInPlace
          open={open === "unfreeze"}
          title={`Unfreeze ${user}?`}
          why="The chain check is clean, so the contacts on the account are the owner's. They can send and cash out again."
          button="Unfreeze"
          placeholder="Who you spoke to, and on which contacts"
          sudo={NEEDS_SUDO.has("users.unfreeze")}
          onConfirm={async (reason) => {
            await adminPost(`${users}/unfreeze`, { reason, release: [] });
            done("Unfrozen");
          }}
          onCancel={() => setOpen(null)}
        />
        {(c.heldRecoveries ?? []).map((h) => (
          <ConfirmInPlace
            key={h.id}
            open={open === `release:${h.id}`}
            title={`Release recovery ${short(h.id)}?`}
            why="Lets the held recovery go ahead. Only do this after you have called the owner on the contacts in the snapshot."
            button="Release"
            placeholder="Who you spoke to"
            sudo={NEEDS_SUDO.has("cases.decide")}
            onConfirm={async (reason) => {
              await adminPost(`/recoveries/${encodeURIComponent(h.id)}/release`, { reason });
              done("Recovery released", false);
            }}
            onCancel={() => setOpen(null)}
          />
        ))}
        {changes.map((chg) => (
          <ConfirmInPlace
            key={chg}
            open={open === `restore:${chg}`}
            title={`Restore the contacts from before change ${short(chg)}?`}
            why="This restores the contacts above, signs out every device, ends held recoveries and unfreezes the account."
            extra={<p className="small">{lines.find((l) => l.startsWith(`change ${chg} `)) ?? ""}</p>}
            button="Restore these contacts"
            placeholder="Who you called, and that they confirmed these contacts"
            sudo={NEEDS_SUDO.has("contacts.confirm")}
            onConfirm={async (reason) => {
              await adminPost(`${users}/confirm-contacts`, { keep: { snapshotOf: chg }, reason });
              done("Contacts restored and account unfrozen");
            }}
            onCancel={() => setOpen(null)}
          />
        ))}
        <ConfirmInPlace
          open={open === "keep"}
          title="Keep the current contacts?"
          why="This keeps the current contacts above, signs out every device, ends held recoveries and unfreezes the account."
          button="Keep current contacts"
          placeholder="Who you called, and that they confirmed these contacts"
          sudo={NEEDS_SUDO.has("contacts.confirm")}
          onConfirm={async (reason) => {
            await adminPost(`${users}/confirm-contacts`, { keep: "current", reason });
            done("Contacts kept and account unfrozen");
          }}
          onCancel={() => setOpen(null)}
        />
      </div>
    </Drawer>
  );
}

function Cases() {
  const router = useRouter();
  const params = useSearchParams();
  const selected = params.get("case");
  const [rows, setRows] = useState<ComplianceCaseRow[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(0);
  const generation = useRef(0);

  useEffect(() => {
    generation.current += 1;
    let live = true;
    adminApi<AdminPage<ComplianceCaseRow>>(`/cases${query({ status: "open" })}`).then(
      (p) => {
        if (!live) return;
        setRows(p.items);
        setNext(p.nextCursor);
        setFailed(false);
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [tick]);

  const more = async () => {
    if (!next) return;
    const asked = generation.current;
    const p = await adminApi<AdminPage<ComplianceCaseRow>>(`/cases${query({ status: "open", cursor: next })}`).catch(() => null);
    if (asked !== generation.current) return;
    if (!p) return setFailed(true);
    setRows((r) => [...(r ?? []), ...p.items]);
    setNext(p.nextCursor);
  };
  const openCase = (id: string) => router.replace(`/admin/cases?case=${encodeURIComponent(id)}`, { scroll: false });

  return (
    <div className="view">
      {failed ? <ErrorBanner title="Couldn’t load compliance cases" body="Nothing has changed. Try again." onRetry={() => setTick((n) => n + 1)} /> : null}
      <div className="ph">
        <div>
          <h1>{CASES.title}</h1>
          <p className="sub">{CASES.sub}</p>
        </div>
      </div>
      <Table
        free
        label="Open compliance cases"
        head={
          <>
            <Th>Case</Th>
            <Th>Kind</Th>
            <Th>User</Th>
            <Th>Opened</Th>
            <Th className="hide-s">Subject</Th>
          </>
        }
      >
        {rows === null ? null : rows.length ? (
          rows.map((c) => (
            <tr
              key={c.id}
              data-href={`/admin/cases?case=${c.id}`}
              className={selected === c.id ? "is-sel" : undefined}
              onClick={(e) => {
                if (!(e.target as HTMLElement).closest("a")) openCase(c.id);
              }}
            >
              <td>
                <Link className="sn" href={`/admin/cases?case=${encodeURIComponent(c.id)}`} scroll={false}>
                  {short(c.id)}
                </Link>
              </td>
              <td>{caseKindLabel(c.kind)}</td>
              <td>
                <span className="who">
                  <Mark seed={c.userName} size={24} framed />
                  <span>@{c.userName}</span>
                </span>
              </td>
              <td className="ink2">{watDateTime(c.openedAt)}</td>
              <td className="ink2 hide-s trunc">{c.subjectId}</td>
            </tr>
          ))
        ) : (
          <EmptyRow cols={5} title="No open cases" body="A case opens when a check needs a person, a user receives more than their daily threshold, or someone presses “It wasn't me”." />
        )}
      </Table>
      {next ? (
        <div className="more">
          <button type="button" className="btn sm btn-line" onClick={() => void more()}>
            Show more
          </button>
        </div>
      ) : null}
      {selected ? <CaseDrawer key={selected} id={selected} onClose={() => router.replace("/admin/cases", { scroll: false })} onChanged={() => setTick((n) => n + 1)} /> : null}
    </div>
  );
}

/** Compliance cases (`vCases` in the drawing): the open ones, oldest first. `?case=` opens one. */
export default function CasesPage() {
  return (
    <Suspense fallback={null}>
      <Cases />
    </Suspense>
  );
}
