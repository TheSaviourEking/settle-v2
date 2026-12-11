"use client";

import { ADMIN_PERMISSION_KEYS, ADMIN_PERMISSIONS, ADMIN_ROLE_LABELS, ADMIN_ROLES, type AdminPage, type AdminRole, type TeamMemberView } from "@settle/contracts";
import { Mark } from "@settle/ui";
import { Fragment, useCallback, useEffect, useState } from "react";
import { useAdmin } from "../../../../components/admin/AdminContext";
import { Chip } from "../../../../components/admin/Chip";
import { ConfirmInPlace } from "../../../../components/admin/ConfirmInPlace";
import { ErrorBanner } from "../../../../components/admin/ErrorBanner";
import { Table, Th } from "../../../../components/admin/Table";
import { ApiError } from "../../../../lib/api";
import { adminApi, adminPost } from "../../../../lib/admin/api";
import { watDateTime } from "../../../../lib/admin/format";

/** What an invite answered. The join link is shown once, here, and never kept: a reload forgets it. */
type InviteResult = { email: string; sent: true } | { email: string; sent: false; link: string };
type Open = { kind: "role" | "disable"; id: string } | null;

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function InviteLine({ r }: { r: InviteResult }) {
  const [copied, setCopied] = useState(false);
  if (r.sent) {
    return (
      <div className="done-line" role="status">
        <Chip state="settled" label="Sent" />
        <span>Invite sent to {r.email}. It lasts 48 hours.</span>
      </div>
    );
  }
  return (
    <div className="done-line" role="status" style={{ flexDirection: "column", gap: 8 }}>
      <span>
        <Chip state="failed" label="Not sent" />
      </span>
      <span>The email didn&apos;t go out. Send them this link yourself; it works once and lasts 48 hours, and it won&apos;t be shown again.</span>
      <span className="linkbox">
        <span className="linkv">{r.link}</span>
        <button
          type="button"
          className="btn sm btn-line"
          onClick={() => {
            void navigator.clipboard?.writeText(r.link).then(() => setCopied(true));
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </span>
    </div>
  );
}

/** Team and roles (`vTeam` in the drawing): the admins, inviting one (Owner), role changes, disabling, and who may do what. */
export default function Team() {
  const { me, toast } = useAdmin();
  const [page, setPage] = useState<AdminPage<TeamMemberView> | null>(null);
  const [failed, setFailed] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [invite, setInvite] = useState({ name: "", email: "", role: "support" as AdminRole });
  const [result, setResult] = useState<InviteResult | null>(null);
  const [open, setOpen] = useState<Open>(null);
  const [newRole, setNewRole] = useState<AdminRole>("support");

  const load = useCallback(async () => {
    try {
      setPage(await adminApi<AdminPage<TeamMemberView>>("/team"));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const own = page?.actions.includes("team.manage") ?? false;

  const sendInvite = async (reason: string) => {
    const name = invite.name.trim();
    const email = invite.email.trim();
    if (!name || !EMAIL.test(email)) throw new ApiError("VALIDATION", "Add their name and a work email first.", 0);
    const r = await adminPost<{ adminId: string; sent: true } | { adminId: string; sent: false; link: string }>("/team/invites", { name, email, role: invite.role, reason });
    setResult(r.sent ? { email, sent: true } : { email, sent: false, link: r.link });
    setInviteOpen(false);
    setInvite({ name: "", email: "", role: "support" });
    toast(r.sent ? "Invite sent" : "Invite not sent");
    await load();
  };

  const changeRole = async (m: TeamMemberView, reason: string) => {
    await adminApi(`/team/${m.id}`, { method: "PATCH", body: JSON.stringify({ role: newRole, reason }) });
    setOpen(null);
    toast("Role changed");
    await load();
  };

  const disable = async (m: TeamMemberView, reason: string) => {
    await adminPost(`/team/${m.id}/disable`, { reason });
    setOpen(null);
    toast("Admin disabled");
    await load();
  };

  const lastActive = (m: TeamMemberView) =>
    m.status === "invited" ? <Chip state="pending" label="Invited, not yet joined" /> : m.status === "disabled" ? "Disabled" : m.lastSeenAt ? watDateTime(m.lastSeenAt) : "–";

  return (
    <div className="view">
      {failed ? <ErrorBanner title="Couldn’t load the team" body="Nothing has changed. Try again." onRetry={() => void load()} /> : null}
      <div className="ph">
        <div>
          <h1>Team and roles</h1>
          <p className="sub">Admins sign in with a passkey: a security key, or the one built into their phone or laptop. Money settings, meaning fees, limits, flags and kill switches, need Owner or Operations.</p>
        </div>
        <div className="acts">
          {page === null ? null : own ? (
            <button
              type="button"
              className="btn sm btn-ink"
              onClick={() => {
                setResult(null);
                setInviteOpen(true);
              }}
            >
              Invite admin
            </button>
          ) : (
            <span className="small">Only Owners can invite admins.</span>
          )}
        </div>
      </div>
      {own ? (
        <ConfirmInPlace
          open={inviteOpen}
          title="Invite an admin"
          why="They get an email to create a passkey. The invite expires in 48 hours and works once."
          extra={
            <div className="row">
              <label style={{ flex: 1, minWidth: 160 }}>
                Name
                <input className="in" autoComplete="off" value={invite.name} onChange={(e) => setInvite({ ...invite, name: e.target.value })} />
              </label>
              <label style={{ flex: 1, minWidth: 200 }}>
                Work email
                <input className="in" type="email" autoComplete="off" placeholder="name@settleme.cash" value={invite.email} onChange={(e) => setInvite({ ...invite, email: e.target.value })} />
              </label>
              <label>
                Role
                <span className="sel">
                  <select value={invite.role} onChange={(e) => setInvite({ ...invite, role: e.target.value as AdminRole })}>
                    {ADMIN_ROLES.map((r) => (
                      <option key={r} value={r}>
                        {ADMIN_ROLE_LABELS[r]}
                      </option>
                    ))}
                  </select>
                </span>
              </label>
            </div>
          }
          button="Send invite"
          sudo
          onConfirm={sendInvite}
          onCancel={() => setInviteOpen(false)}
        />
      ) : null}
      {result ? <InviteLine r={result} /> : null}

      <Table
        free
        label="Admins"
        head={
          <>
            <Th>Admin</Th>
            <Th>Email</Th>
            <Th>Role</Th>
            <Th>Last active</Th>
            {own ? (
              <th scope="col">
                <span className="sr">Actions</span>
              </th>
            ) : null}
          </>
        }
      >
        {(page?.items ?? []).map((m) => {
          const mine = m.id === me.id;
          const acts = own && !mine && m.status !== "disabled";
          return (
            <Fragment key={m.id}>
              <tr>
                <td>
                  <span className="who">
                    <Mark seed={m.id} size={24} framed />
                    <span className={m.status === "invited" ? "muted" : undefined}>{m.name}</span>
                    {mine ? <span className="small"> you</span> : null}
                  </span>
                </td>
                <td className="ink2">{m.email}</td>
                <td>{m.role === "owner" || m.role === "operations" ? <b style={{ fontWeight: 500 }}>{ADMIN_ROLE_LABELS[m.role]}</b> : ADMIN_ROLE_LABELS[m.role]}</td>
                <td className="ink2">{lastActive(m)}</td>
                {own ? (
                  <td className="r">
                    {acts ? (
                      <>
                        <button
                          type="button"
                          className="btn sm btn-quiet"
                          onClick={() => {
                            setNewRole(m.role);
                            setOpen({ kind: "role", id: m.id });
                          }}
                        >
                          Change role
                        </button>
                        <button type="button" className="btn sm btn-quiet" onClick={() => setOpen({ kind: "disable", id: m.id })}>
                          Disable
                        </button>
                      </>
                    ) : null}
                  </td>
                ) : null}
              </tr>
              {acts ? (
                <tr>
                  <td colSpan={5} style={{ height: 0, padding: 0, border: 0 }}>
                    <ConfirmInPlace
                      open={open?.kind === "role" && open.id === m.id}
                      title={`Change ${m.name}'s role?`}
                      why="It applies from their next request. Money settings need Owner or Operations."
                      extra={
                        <label>
                          New role
                          <span className="sel">
                            <select value={newRole} onChange={(e) => setNewRole(e.target.value as AdminRole)}>
                              {ADMIN_ROLES.map((r) => (
                                <option key={r} value={r}>
                                  {ADMIN_ROLE_LABELS[r]}
                                </option>
                              ))}
                            </select>
                          </span>
                        </label>
                      }
                      button="Change role"
                      sudo
                      onConfirm={(reason) => changeRole(m, reason)}
                      onCancel={() => setOpen(null)}
                    />
                    <ConfirmInPlace
                      open={open?.kind === "disable" && open.id === m.id}
                      title={`Disable ${m.name}?`}
                      why="Their passkeys are revoked and their sessions end now. They can't sign in again unless they are invited again."
                      button="Disable admin"
                      sudo
                      onConfirm={(reason) => disable(m, reason)}
                      onCancel={() => setOpen(null)}
                    />
                  </td>
                </tr>
              ) : null}
            </Fragment>
          );
        })}
      </Table>

      <div className="sect">
        <h2>Permissions</h2>
        <span className="small">Filled dot: allowed. Bold rows are money settings.</span>
      </div>
      <div className="tw free">
        <table className="t matrix" aria-label="Permissions">
          <thead>
            <tr>
              <Th>Permission</Th>
              {ADMIN_ROLES.map((r) => (
                <th key={r} scope="col" className="c">
                  {ADMIN_ROLE_LABELS[r]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ADMIN_PERMISSION_KEYS.map((p) => {
              const row = ADMIN_PERMISSIONS[p];
              const roles = row.roles as readonly AdminRole[];
              return (
                <tr key={p} {...("money" in row ? { className: "money" } : {})}>
                  <td>{row.label}</td>
                  {ADMIN_ROLES.map((r) => (
                    <td key={r} className="c">
                      {roles.includes(r) ? (
                        <span className="dot" role="img" aria-label={`Allowed for ${ADMIN_ROLE_LABELS[r]}`} />
                      ) : (
                        <span className="dash" role="img" aria-label={`Not allowed for ${ADMIN_ROLE_LABELS[r]}`}>
                          –
                        </span>
                      )}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
