"use client";

import { ADMIN_ROLE_LABELS, CONFIG_EDITABLE, type AdminPage, type ConfigEditable, type ConfigHistoryRow, type ConfigKind, type ConfigRowView, type ConfigView } from "@settle/contracts";
import Link from "next/link";
import { Fragment, useCallback, useEffect, useState } from "react";
import { useAdmin } from "../../../../components/admin/AdminContext";
import { Chip } from "../../../../components/admin/Chip";
import { ConfirmInPlace } from "../../../../components/admin/ConfirmInPlace";
import { EmptyRow } from "../../../../components/admin/EmptyRow";
import { ErrorBanner } from "../../../../components/admin/ErrorBanner";
import { ReviewConfirm } from "../../../../components/admin/ReviewConfirm";
import { Table, Th } from "../../../../components/admin/Table";
import { ApiError } from "../../../../lib/api";
import { adminApi, adminPost } from "../../../../lib/admin/api";
import { configText, watDate, watDateTime } from "../../../../lib/admin/format";
import { groupOf, historyOf, impactLines, inputText, parseSetting, watIso, whenLabel, withValue } from "../../../../lib/admin/settings";

const OWNER_LINE = "Only an Owner changes approval thresholds.";
const CONFLICT_LINE = "This setting changed while you were editing. Check the new value and try again.";
const KINDS: ConfigKind[] = ["fee_schedule", "limit_tiers", "risk_settings"];
const KIND_NOUN: Record<ConfigKind, string> = { fee_schedule: "fees", limit_tiers: "limits", risk_settings: "these settings", feature_flags: "flags" };

const keyOf = (r: { kind: ConfigKind; path: readonly string[] }): string => `${r.kind}:${r.path.join(".")}`;
const entryOf = (r: ConfigRowView): ConfigEditable | undefined => CONFIG_EDITABLE.find((e) => keyOf(e) === keyOf(r));

type Form = { val: string; when: "now" | "at"; date: string; time: string; reason: string };
type Step = "idle" | "form" | "review" | "done";

/** Today's date in WAT, for the date input. */
const todayWat = (): string => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);

/** The big figure: a percent, seconds or dollars. */
function Big({ row, value }: { row: Pick<ConfigRowView, "unit">; value: string }) {
  const t = configText(row.unit, value);
  if (row.unit === "bps") return <span className="amt">{t.replace("%", "")}<span className="dec">%</span></span>;
  if (row.unit === "seconds") return <span className="amt">{t.replace(" s", "")}<span className="dec">s</span></span>;
  return <span className="amt">{t}</span>;
}

/**
 * Fees and limits (`vFees` in the drawing): every setting the console may change, versioned and effective-dated; one
 * at a time is changed now or scheduled, reviewed and confirmed by typing CONFIRM; scheduled changes can be cancelled.
 */
export default function Fees() {
  const { me, toast } = useAdmin();
  const [view, setView] = useState<ConfigView | null>(null);
  const [history, setHistory] = useState<Partial<Record<ConfigKind, ConfigHistoryRow[]>>>({});
  const [failed, setFailed] = useState(false);
  const [sel, setSel] = useState("fee_schedule:cashoutFeeBps");
  const [step, setStep] = useState<Step>("idle");
  const [form, setForm] = useState<Form>({ val: "", when: "now", date: todayWat(), time: "18:00", reason: "" });
  const [done, setDone] = useState<{ when: "now" | "at"; msg: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const v = await adminApi<ConfigView>("/config");
      const h = await Promise.all(KINDS.map((k) => adminApi<AdminPage<ConfigHistoryRow>>(`/config/${k}/history`).then((p) => [k, p.items] as const)));
      setView(v);
      setHistory(Object.fromEntries(h));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const rows = view?.rows ?? [];
  const actions = view?.actions ?? [];
  const row = rows.find((r) => keyOf(r) === sel);
  const entry = row ? entryOf(row) : undefined;
  const readOnly = (r: ConfigRowView) => !actions.includes(r.perm);
  const ownerOnly = (r: ConfigRowView) => r.perm === "team.manage" && !actions.includes("team.manage") && actions.includes("config.fees");
  const pendingOf = (r: ConfigRowView) => view?.kinds[r.kind].scheduled ?? null;
  const ttl = rows.find((r) => r.path.join(".") === "quoteTtlSeconds")?.value ?? "";
  const scheduled = rows.filter((r) => r.scheduled && r.scheduled.value !== r.value);

  const choose = (r: ConfigRowView) => {
    setSel(keyOf(r));
    setNotice(null);
    setDone(null);
    setStep("idle");
  };
  const startForm = () => {
    setForm({ val: "", when: "now", date: todayWat(), time: "18:00", reason: "" });
    setNotice(null);
    setStep("form");
  };

  const parsed = entry ? parseSetting(entry, form.val) : null;
  const at = form.when === "now" ? "now" : watIso(form.date, form.time);
  const whenText = at ? whenLabel(at) : "the chosen time";
  const same = parsed?.ok === true && row !== undefined && String(parsed.value) === row.value;
  const valid = parsed?.ok === true && !same && form.reason.trim() !== "" && at !== null;

  const apply = async () => {
    if (!row || !entry || !view || parsed?.ok !== true || !at) return;
    const kind = view.kinds[row.kind];
    try {
      await adminPost(`/config/${row.kind}`, {
        value: withValue(kind.value, row.path, parsed.value),
        baseVersion: kind.version,
        effectiveFrom: at,
        reason: form.reason.trim(),
        confirm: "CONFIRM",
      });
    } catch (e) {
      if (e instanceof ApiError && e.code === "CONFLICT") {
        await load();
        setNotice(CONFLICT_LINE);
        setStep("idle");
        return;
      }
      // A cross-kind rule names what it would break: show the api's own words.
      if (e instanceof ApiError && e.code === "CONFIG_INVALID" && e.apiMessage) throw new ApiError(e.code, e.apiMessage, e.status, e.detail, e.apiMessage);
      throw e;
    }
    const before = configText(row.unit, row.value);
    const after = configText(row.unit, String(parsed.value));
    const msg =
      at === "now"
        ? `${row.label} is now ${after}.${row.kind === "fee_schedule" ? ` Quotes already shown keep ${before}.` : ""}`
        : `${row.label} changes to ${after} at ${whenLabel(at)}. You can cancel it until then.`;
    setDone({ when: at === "now" ? "now" : "at", msg });
    setStep("done");
    toast(at === "now" ? "Change applied" : "Change scheduled");
    await load();
  };

  const cancelScheduled = async (r: ConfigRowView, reason: string) => {
    await adminPost(`/config/${r.kind}/cancel-scheduled`, { reason });
    setCancelOpen(null);
    toast("Scheduled change cancelled");
    await load();
  };

  const versionOf = (r: ConfigRowView, v: number) => (history[r.kind] ?? []).find((h) => h.version === v);

  return (
    <div className="view">
      {failed ? <ErrorBanner title="Couldn’t load fees and limits" body="Nothing has changed. Try again." onRetry={() => void load()} /> : null}
      <div className="ph">
        <div>
          <h1>Fees and limits</h1>
          <p className="sub">Every value is versioned and effective-dated. A quote locks the fee and rate the user saw, and each ledger entry records the fee actually applied.</p>
        </div>
      </div>
      {view && !actions.includes("config.fees") ? (
        <div className="ro" role="note">
          <b>You don’t have permission to change fees</b>
          <p>Fees and limits need Owner or Operations. You’re viewing as {ADMIN_ROLE_LABELS[me.role]}. Ask an Owner or an Operations admin to make a change.</p>
        </div>
      ) : null}
      <Table
        free
        label="Settings"
        head={
          <>
            <Th>Setting</Th>
            <Th right>Current</Th>
            <Th>Version</Th>
            <Th>In effect since</Th>
            <Th>Scheduled</Th>
            <th scope="col">
              <span className="sr">Action</span>
            </th>
          </>
        }
      >
        {rows.map((r, i) => {
          const group = groupOf(r);
          const first = i === 0 || groupOf(rows[i - 1] as ConfigRowView) !== group;
          const on = keyOf(r) === sel;
          const next = r.scheduled && r.scheduled.value !== r.value ? r.scheduled : null;
          return (
            <Fragment key={keyOf(r)}>
              {first ? (
                <tr className="grp">
                  <td colSpan={6}>{group}</td>
                </tr>
              ) : null}
              <tr className={on ? "is-sel" : undefined} tabIndex={0} onClick={() => choose(r)} onKeyDown={(e) => e.key === "Enter" && choose(r)}>
                <td>
                  <b style={{ fontWeight: on ? 500 : 450 }}>{r.label}</b>
                </td>
                <td className="num">{configText(r.unit, r.value)}</td>
                <td className="ink2">v{r.version}</td>
                <td className="ink2">{watDateTime(r.effectiveFrom)} WAT</td>
                <td>
                  {next ? (
                    <span className="diff">
                      {configText(r.unit, next.value)} from {watDate(next.at)}
                    </span>
                  ) : (
                    <span className="muted">–</span>
                  )}
                </td>
                <td className="r">
                  {ownerOnly(r) ? (
                    <span className="small">{OWNER_LINE}</span>
                  ) : readOnly(r) ? null : (
                    <button
                      type="button"
                      className="link"
                      onClick={(e) => {
                        e.stopPropagation();
                        choose(r);
                        if (!pendingOf(r)) {
                          setForm({ val: "", when: "now", date: todayWat(), time: "18:00", reason: "" });
                          setStep("form");
                        }
                      }}
                    >
                      Change
                    </button>
                  )}
                </td>
              </tr>
            </Fragment>
          );
        })}
      </Table>

      {row && entry ? (
        <div className="fpanel">
          <div>
            {notice ? (
              <p className="hint-err" role="alert" style={{ marginTop: 24 }}>
                {notice}
              </p>
            ) : null}
            {step === "done" && done ? (
              <>
                <h2>{row.label}</h2>
                <div className="done-line" role="status">
                  <Chip state="settled" label={done.when === "now" ? "Applied" : "Scheduled"} />
                  <span>{done.msg}</span>
                </div>
                <p className="bigbal" style={{ marginTop: 12 }}>
                  <Big row={row} value={row.value} />
                </p>
                <div style={{ marginTop: 16, display: "flex", gap: 8 }}>
                  <Link className="btn sm btn-line" href="/admin/audit">
                    See audit entry
                  </Link>
                  <button type="button" className="btn sm btn-quiet" onClick={() => setStep("idle")}>
                    Done
                  </button>
                </div>
              </>
            ) : step === "review" && parsed?.ok && at ? (
              <ReviewConfirm
                title="Review change"
                lead={`${row.label}. Check both columns, then type CONFIRM.`}
                before={{ label: `Now, v${row.version}`, value: <Big row={row} value={row.value} />, sub: `Since ${watDateTime(row.effectiveFrom)}` }}
                after={{ label: `After, v${row.version + 1}`, value: <Big row={row} value={String(parsed.value)} />, sub: at === "now" ? "From the moment you confirm" : `From ${whenText}` }}
                reason={form.reason.trim()}
                impact={impactLines(entry, row.value, parsed.value, whenText, ttl)}
                confirmLabel={`Type CONFIRM to ${at === "now" ? "apply" : "schedule"} this change`}
                button={at === "now" ? "Apply change" : "Schedule change"}
                onConfirm={apply}
                onBack={() => setStep("form")}
              />
            ) : step === "form" && !readOnly(row) && !pendingOf(row) ? (
              <>
                <h2>Schedule a change to {row.label.toLowerCase()}</h2>
                <p className="lead">
                  {row.help} Now {configText(row.unit, row.value)}, v{row.version}.
                </p>
                <form
                  className="form"
                  noValidate
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (valid) setStep("review");
                  }}
                >
                  <label className="field">
                    <span>New value</span>
                    <span className="unit">
                      {row.unit === "usd" ? <em>$</em> : null}
                      <input inputMode="decimal" value={form.val} placeholder={inputText(row.unit, row.value)} aria-describedby="fvh" onChange={(e) => setForm({ ...form, val: e.target.value })} />
                      {row.unit === "bps" ? <em>%</em> : row.unit === "seconds" ? <em>s</em> : null}
                    </span>
                    <span className="help" id="fvh">
                      Between {configText(row.unit, entry.unit === "usd" ? entry.min.toFixed(2) : String(entry.min))} and {configText(row.unit, entry.unit === "usd" ? entry.max.toFixed(2) : String(entry.max))}.
                    </span>
                  </label>
                  <div className="field">
                    <span id="whenl">Takes effect</span>
                    <div className="when">
                      <div className="seg" role="group" aria-labelledby="whenl">
                        <button type="button" aria-pressed={form.when === "now"} onClick={() => setForm({ ...form, when: "now" })}>
                          Now
                        </button>
                        <button type="button" aria-pressed={form.when === "at"} onClick={() => setForm({ ...form, when: "at" })}>
                          At a date and time
                        </button>
                      </div>
                      {form.when === "at" ? (
                        <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
                          <label className="sr" htmlFor="fd">
                            Date
                          </label>
                          <input className="in" type="date" id="fd" value={form.date} min={todayWat()} onChange={(e) => setForm({ ...form, date: e.target.value })} />
                          <label className="sr" htmlFor="ft">
                            Time
                          </label>
                          <input className="in" type="time" id="ft" value={form.time} step={900} onChange={(e) => setForm({ ...form, time: e.target.value })} />
                          <span className="small">WAT</span>
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <label className="field">
                    <span>Reason, required</span>
                    <textarea className="in" rows={3} placeholder="Why this value, with the review or incident it comes from" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
                  </label>
                  <div className="impact" id="impact" aria-live="polite">
                    {parsed === null ? (
                      <p>Enter a new value to see what changes.</p>
                    ) : !parsed.ok ? (
                      <p className="hint-err">{parsed.error}</p>
                    ) : same ? (
                      <p>That is the current value. Nothing would change.</p>
                    ) : (
                      impactLines(entry, row.value, parsed.value, whenText, ttl).map((l) => <p key={l}>{l}</p>)
                    )}
                  </div>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <button className="btn sm btn-ink" type="submit" disabled={!valid}>
                      Review change
                    </button>
                    <button type="button" className="btn sm btn-quiet" onClick={() => setStep("idle")}>
                      Cancel
                    </button>
                  </div>
                </form>
              </>
            ) : (
              <>
                <h2>{row.label}</h2>
                <p className="lead">{row.help}</p>
                <p className="bigbal">
                  <Big row={row} value={row.value} />
                </p>
                <p className="small">
                  v{row.version}, since {watDateTime(row.effectiveFrom)}
                </p>
                {readOnly(row) ? (
                  ownerOnly(row) ? (
                    <p className="small" style={{ marginTop: 12 }}>
                      {OWNER_LINE}
                    </p>
                  ) : null
                ) : pendingOf(row) ? (
                  <div className="ro" role="note" style={{ marginTop: 16 }}>
                    <p>
                      A change to {KIND_NOUN[row.kind]} is already scheduled for {watDateTime(pendingOf(row)?.at ?? "")} WAT. Cancel it under Scheduled changes before making another.
                    </p>
                  </div>
                ) : (
                  <div style={{ marginTop: 16 }}>
                    <button type="button" className="btn sm btn-ink" onClick={startForm}>
                      Schedule a change
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
          <div>
            <h2>History</h2>
            <p className="lead">{row.label}, newest first. Versions are never edited.</p>
            <Table
              free
              label={`${row.label} history`}
              head={
                <>
                  <Th>Version</Th>
                  <Th right>Value</Th>
                  <Th>Effective from</Th>
                  <Th>Set by</Th>
                  <Th>Reason</Th>
                </>
              }
            >
              {historyOf(history[row.kind] ?? [], row.path).map((h) => (
                <tr key={h.version}>
                  <td>
                    v{h.version}
                    {h.version === row.version ? <span className="small"> current</span> : null}
                  </td>
                  <td className="num">{h.after === null ? "–" : configText(row.unit, h.after)}</td>
                  <td className="ink2">{watDateTime(h.effectiveFrom)}</td>
                  <td>{h.actor}</td>
                  <td className="trunc ink2" title={h.reason}>
                    {h.reason}
                  </td>
                </tr>
              ))}
            </Table>
          </div>
        </div>
      ) : null}

      <div className="sect">
        <h2>Scheduled changes</h2>
      </div>
      <Table
        free
        label="Scheduled changes"
        head={
          <>
            <Th>Setting</Th>
            <Th>Change</Th>
            <Th>Takes effect</Th>
            <Th>Set by</Th>
            <Th>Reason</Th>
            <th scope="col">
              <span className="sr">Action</span>
            </th>
          </>
        }
      >
        {scheduled.length ? (
          scheduled.map((r) => {
            const s = r.scheduled;
            if (!s) return null;
            const v = versionOf(r, s.version);
            const mayCancel = actions.includes("config.fees") && actions.includes(r.perm);
            const id = keyOf(r);
            return (
              <Fragment key={id}>
                <tr>
                  <td>{r.label}</td>
                  <td className="diff">
                    <s>{configText(r.unit, r.value)}</s>
                    <span className="ar">→</span>
                    {configText(r.unit, s.value)}
                  </td>
                  <td>{watDateTime(s.at)} WAT</td>
                  <td>{v?.actor ?? ""}</td>
                  <td className="trunc ink2" title={v?.reason ?? ""}>
                    {v?.reason ?? ""}
                  </td>
                  <td className="r">
                    {mayCancel ? (
                      <button type="button" className="btn sm btn-quiet" onClick={() => setCancelOpen(id)}>
                        Cancel
                      </button>
                    ) : null}
                  </td>
                </tr>
                {mayCancel ? (
                  <tr>
                    <td colSpan={6} style={{ height: 0, padding: 0, border: 0 }}>
                      <ConfirmInPlace
                        open={cancelOpen === id}
                        title={`Cancel the scheduled change to ${r.label}?`}
                        why={`It stays at ${configText(r.unit, r.value)}.`}
                        button="Cancel scheduled change"
                        sudo
                        onConfirm={(reason) => cancelScheduled(r, reason)}
                        onCancel={() => setCancelOpen(null)}
                      />
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })
        ) : (
          <EmptyRow cols={6} title="No scheduled changes" body="Changes set for a later date and time show here until they take effect." />
        )}
      </Table>
    </div>
  );
}
