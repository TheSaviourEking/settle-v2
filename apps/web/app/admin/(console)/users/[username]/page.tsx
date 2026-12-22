"use client";

import { NEEDS_SUDO, type AdminPermission, type AdminUserDetail, type JournalRow } from "@settle/contracts";
import { Mark } from "@settle/ui";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useAdmin } from "../../../../../components/admin/AdminContext";
import { useLinkOrigin } from "../../../../../components/Origins";
import { BigAmt } from "../../../../../components/admin/BigAmt";
import { Chip } from "../../../../../components/admin/Chip";
import { ConfirmInPlace } from "../../../../../components/admin/ConfirmInPlace";
import { EmptyRow } from "../../../../../components/admin/EmptyRow";
import { ErrorBanner } from "../../../../../components/admin/ErrorBanner";
import { Masked } from "../../../../../components/admin/Masked";
import { Sev } from "../../../../../components/admin/Sev";
import { Table, Th } from "../../../../../components/admin/Table";
import { UserActions, type UserAction } from "../../../../../components/admin/UserActions";
import { ApiError } from "../../../../../lib/api";
import { adminApi, adminPost } from "../../../../../lib/admin/api";
import { linkText } from "../../../../../lib/config";
import { USER } from "../../../../../lib/admin/copy";
import { usd, watDate, watDateTime } from "../../../../../lib/admin/format";

const REVEAL_MS = 60_000;
type Field = "email" | "phone" | `bank:${string}`;
type Open = UserAction | `reveal:${Field}` | null;

const fieldLabel = (f: Field): string => (f === "email" ? "email" : f === "phone" ? "phone" : "bank account number");

function Kv({ k, children, num }: { k: ReactNode; children: ReactNode; num?: boolean }) {
  return (
    <div>
      <dt>{k}</dt>
      <dd {...(num ? { className: "num" } : {})}>{children}</dd>
    </div>
  );
}

function Activity({ rows }: { rows: JournalRow[] }) {
  if (!rows.length) {
    return (
      <p className="small" style={{ padding: "12px 0", borderTop: "1px solid var(--line)" }}>
        No money movements yet.
      </p>
    );
  }
  return (
    <Table free head={<><Th>Payment</Th><Th>Time</Th><Th>Type</Th><Th right>Amount</Th></>}>
      {rows.map((r) => (
        <tr key={r.entryId}>
          <td>
            <span className="who">
              <Mark seed={r.serial ?? r.entryId} size={24} />
              <Link className="sn" href={`/admin/ledger?entry=${encodeURIComponent(r.entryId)}`}>
                {r.serial ?? r.label}
              </Link>
            </span>
          </td>
          <td className="ink2">{watDateTime(r.at)}</td>
          <td>{r.label}</td>
          <td className="num">{usd(r.amount)}</td>
        </tr>
      ))}
    </Table>
  );
}

/** One user (`vUser` in the drawing): who they are, what they hold and why, and what an admin may do about it. */
export default function UserPage() {
  const { username } = useParams<{ username: string }>();
  const site = useLinkOrigin();
  const { toast } = useAdmin();
  const [u, setU] = useState<AdminUserDetail | null>(null);
  const [missing, setMissing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<Open>(null);
  const [shown, setShown] = useState<Partial<Record<Field, string>>>({});
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const base = `/users/${encodeURIComponent(username)}`;

  const load = useCallback(() => {
    adminApi<AdminUserDetail>(base).then(
      (v) => {
        setU(v);
        setFailed(false);
      },
      (e: unknown) => (e instanceof ApiError && e.code === "NOT_FOUND" ? setMissing(true) : setFailed(true)),
    );
  }, [base]);
  useEffect(load, [load]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  if (missing) {
    return (
      <div className="view">
        <div className="ph">
          <div>
            <h1>No user called @{username}</h1>
            <p className="sub">Check the link, or search from the top bar.</p>
          </div>
        </div>
      </div>
    );
  }
  if (!u) return failed ? <ErrorBanner title="Couldn’t load this user" body="Nothing has changed. Try again." onRetry={load} /> : null;

  const p = u.profile;
  const frozen = p.status === "frozen";
  const can = (perm: AdminPermission) => u.actions.includes(perm);
  const close = () => setOpen(null);

  /** A change: POST it, say so, close the confirm and read the user again. */
  const change = (path: string, body: object, done: string) => async () => {
    await adminPost(`${base}${path}`, body);
    close();
    toast(done);
    load();
  };
  const reveal = async (f: Field, reason: string) => {
    const { value } = await adminPost<{ value: string }>(`${base}/reveal`, { field: f, reason }).catch((e: unknown) => {
      // 20 reveals an hour per admin: the console says so in its own words.
      throw e instanceof ApiError && e.code === "RATE_LIMITED" ? new ApiError(e.code, USER.revealCap, e.status) : e;
    });
    close();
    setShown((s) => ({ ...s, [f]: value }));
    timers.current.push(setTimeout(() => setShown((s) => ({ ...s, [f]: undefined })), REVEAL_MS));
  };
  const confirmFor = (f: Field) => (
    <ConfirmInPlace
      key={f}
      open={open === `reveal:${f}`}
      title={USER.revealTitle(fieldLabel(f))}
      why={USER.revealWhy}
      button="Reveal"
      placeholder={USER.revealPlaceholder}
      sudo={NEEDS_SUDO.has("pii.reveal")}
      onConfirm={(r) => reveal(f, r)}
      onCancel={close}
    />
  );
  const balance: Array<[string, string]> = [
    ["Payments received", u.balance.received],
    ["Transfers in", u.balance.transfersIn],
    ["Transfers out", u.balance.transfersOut],
    ["Cash-outs", u.balance.cashOuts],
    ["Cash-out fees", u.balance.fees],
    ["Refunds", u.balance.refunds],
    ["Adjustments", u.balance.adjustments],
  ];
  const total = (BigInt(u.balance.available) + BigInt(u.balance.reserved)).toString();
  const contact = (kind: "email" | "phone") => u.contacts.find((c) => c.kind === kind);
  const maskedRow = (kind: "email" | "phone", label: string) => {
    const c = contact(kind);
    return (
      <Kv k={label}>
        {c ? <Masked masked={c.masked} value={shown[kind]} label={kind} canReveal={can("pii.reveal")} onReveal={() => setOpen(`reveal:${kind}`)} /> : <span className="muted">None</span>}
      </Kv>
    );
  };

  return (
    <div className="view">
      <Link className="back" href="/admin/users">
        ← Users
      </Link>
      <div className="uhead">
        <Mark seed={p.username} size={64} framed />
        <div>
          <h1>{p.name}</h1>
          <div className="meta">
            <span>@{p.username}</span>
            <span>Tier {p.tier}</span>
            <span>Joined {watDate(p.joinedAt)}</span>
            <Chip state={p.status} label={frozen ? "Frozen" : "Active"} />
            {u.codeLockout ? <Chip state="stuck" label="Code lockout" /> : null}
            {p.moneyOutLockedUntil && new Date(p.moneyOutLockedUntil) > new Date() ? <span>Money out locked until {watDateTime(p.moneyOutLockedUntil)}</span> : null}
          </div>
        </div>
      </div>
      <UserActions actions={u.actions} frozen={frozen} lockout={u.codeLockout} onOpen={(a) => setOpen(open === a ? null : a)} />
      <ConfirmInPlace
        open={open === "freeze"}
        title={frozen ? USER.unfreezeTitle(p.name) : USER.freezeTitle(p.name)}
        why={frozen ? USER.unfreezeWhy : USER.freezeWhy}
        button={frozen ? USER.unfreeze : USER.freeze}
        sudo={NEEDS_SUDO.has(frozen ? "users.unfreeze" : "users.freeze")}
        onConfirm={(reason) => change(frozen ? "/unfreeze" : "/freeze", { reason }, frozen ? "Unfrozen" : "Frozen")()}
        onCancel={close}
      />
      <ConfirmInPlace
        open={open === "unlock"}
        title={USER.unlockTitle(p.name)}
        why={USER.unlockWhy}
        button="Unlock"
        sudo={NEEDS_SUDO.has("codes.unlock")}
        onConfirm={(reason) => change("/unlock-codes", { reason }, "Unlocked")()}
        onCancel={close}
      />
      <ConfirmInPlace
        open={open === "reprovision"}
        title={USER.reprovisionTitle}
        why={USER.reprovisionWhy}
        button="Send provisioning again"
        sudo={NEEDS_SUDO.has("wallet.reprovision")}
        onConfirm={(reason) => change("/reprovision", { reason }, "Provisioning queued")()}
        onCancel={close}
      />
      <ConfirmInPlace
        open={open === "note"}
        title={USER.noteTitle}
        why={USER.noteWhy}
        button="Add note"
        fieldLabel="Note, saved to the audit log"
        emptyError="Write the note first."
        placeholder={USER.notePlaceholder}
        sudo={NEEDS_SUDO.has("notes.add")}
        onConfirm={(text) => change("/notes", { text }, "Note added")()}
        onCancel={close}
      />
      {confirmFor("email")}
      {confirmFor("phone")}
      {u.bankAccounts.map((b) => confirmFor(`bank:${b.id}`))}

      <div className="ugrid">
        <div>
          <div className="sect">
            <h2>Balance</h2>
            <span className="small">Derived from the ledger</span>
          </div>
          <p className="bigbal" data-testid="user-balance">
            <BigAmt micros={total} />
          </p>
          <p className="small">
            {usd(u.balance.available)} available{u.balance.reserved !== "0" ? `, ${usd(u.balance.reserved)} reserved for money out in flight` : ""}.
          </p>
          <dl className="kv kt" style={{ marginTop: 12 }}>
            {balance.map(([k, v]) => (
              <Kv key={k} k={k} num>
                {usd(v)}
              </Kv>
            ))}
            <div className="tot">
              <dt>Balance</dt>
              <dd>{usd(total)}</dd>
            </div>
          </dl>
          <div className="sect">
            <h2>Activity</h2>
            <Link className="small link" href="/admin/ledger">
              All money movements
            </Link>
          </div>
          <Activity rows={u.activity} />
          {u.openDiscrepancies.length ? (
            <>
              <div className="sect">
                <h2>Open discrepancies</h2>
              </div>
              <dl className="kv kt">
                {u.openDiscrepancies.map((d) => (
                  <Kv key={d.serial} k={<Link className="link" href={`/admin/recon?case=${encodeURIComponent(d.serial)}`}>{d.serial}</Link>}>
                    <Sev s={d.severity} /> {usd(d.amount)}
                  </Kv>
                ))}
              </dl>
            </>
          ) : null}
          {u.openCases.length ? (
            <>
              <div className="sect">
                <h2>Open compliance cases</h2>
              </div>
              <dl className="kv kt">
                {u.openCases.map((c) => (
                  <Kv key={c.id} k={<Link className="link" href={`/admin/cases?case=${encodeURIComponent(c.id)}`}>{c.kind.replaceAll("_", " ")}</Link>}>
                    Opened {watDateTime(c.openedAt)}
                  </Kv>
                ))}
              </dl>
            </>
          ) : null}
        </div>
        <div>
          <div className="sect">
            <h2>Profile</h2>
            <span className="small">Personal data is masked</span>
          </div>
          <dl className="kv kt">
            <Kv k="Name">{p.name}</Kv>
            {maskedRow("email", "Email")}
            {maskedRow("phone", "Phone")}
            <Kv k="Payment page">{linkText(site, p.username)}</Kv>
            <Kv k="Identity">
              {[u.identity.ninVerified ? "NIN verified" : "No NIN", u.identity.bvnVerified ? "BVN verified" : "No BVN", u.identity.addressOnFile ? "address on file" : "no address"].join(", ")}
            </Kv>
            <Kv k="Wallet">{p.walletStatus}</Kv>
            {p.frozenAt ? <Kv k="Frozen">{watDateTime(p.frozenAt)}</Kv> : null}
          </dl>
          <div className="sect">
            <h2>Verified bank accounts</h2>
          </div>
          {u.bankAccounts.length ? (
            <dl className="kv kt">
              {u.bankAccounts.map((b) => (
                <div key={b.id} style={{ display: "contents" }}>
                  <Kv k={`${b.accountName}, bank ${b.bankCode}`}>{b.verified ? "Verified" : "Not verified"}</Kv>
                  <Kv k="Account number">
                    <Masked masked={b.masked} value={shown[`bank:${b.id}`]} label="bank account number" canReveal={can("pii.reveal")} onReveal={() => setOpen(`reveal:bank:${b.id}`)} />
                  </Kv>
                </div>
              ))}
            </dl>
          ) : (
            <p className="small" style={{ padding: "10px 0", borderTop: "1px solid var(--line)" }}>
              None.
            </p>
          )}
          <div className="sect">
            <h2>Wallet addresses</h2>
            <span className="small">For support with payers only</span>
          </div>
          <div style={{ borderTop: "1px solid var(--line)" }}>
            {u.walletAddresses.length ? (
              u.walletAddresses.map((w) => (
                <details className="wal" key={`${w.chain}${w.address}`}>
                  <summary>{w.chain[0]?.toUpperCase() + w.chain.slice(1)}</summary>
                  <p className="addr">{w.address}</p>
                </details>
              ))
            ) : (
              <p className="small" style={{ padding: "10px 0" }}>
                None yet.
              </p>
            )}
          </div>
          <div className="sect">
            <h2>Sessions</h2>
          </div>
          <Table free head={<><Th>Device</Th><Th>Started</Th><Th>Ends</Th></>}>
            {u.sessions.length === 0 ? <EmptyRow cols={3} title="No sessions" body="They aren't signed in on any device." /> : null}
            {u.sessions.map((s, i) => (
              <tr key={i}>
                <td className="trunc">{s.device || "Unknown device"}</td>
                <td className="ink2">{watDateTime(s.startedAt)}</td>
                <td className="ink2">{s.revoked ? "Signed out" : watDateTime(s.expiresAt)}</td>
              </tr>
            ))}
          </Table>
          <div className="sect">
            <h2>Notes</h2>
            <span className="small">Admins only</span>
          </div>
          <div className="notes" style={{ borderTop: "1px solid var(--line)" }}>
            {u.notes.length ? (
              u.notes.map((n) => (
                <div className="note" key={n.id}>
                  <p>{n.text}</p>
                  <p className="by">
                    {n.admin}, {watDateTime(n.at)}
                  </p>
                </div>
              ))
            ) : (
              <p className="small" style={{ padding: "12px 0" }}>
                No notes yet.
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
