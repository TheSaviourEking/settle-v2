"use client";

import { ADMIN_ROLE_LABELS, type FeatureFlags } from "@settle/contracts";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { useAdmin } from "../../../../../components/admin/AdminContext";
import { ConfirmInPlace } from "../../../../../components/admin/ConfirmInPlace";
import { EmptyRow } from "../../../../../components/admin/EmptyRow";
import { ErrorBanner } from "../../../../../components/admin/ErrorBanner";
import { ReviewConfirm } from "../../../../../components/admin/ReviewConfirm";
import { Table, Th } from "../../../../../components/admin/Table";
import { useFlags } from "../../../../../components/admin/useFlags";
import { ApiError } from "../../../../../lib/api";
import { adminPost } from "../../../../../lib/admin/api";
import { watDateTime } from "../../../../../lib/admin/format";
import { FLAG_INFO, flagDiff, flagImpact, flagWord, historyOf, isFlagKey, type FlagKey } from "../../../../../lib/admin/settings";

const CONFLICT_LINE = "This setting changed while you were editing. Check the new value and try again.";
const CANCELLED_LINE = "A scheduled flag change was cancelled; set it again.";

/** One flag (`vFlag` in the drawing): its value, a kill switch's own section, and its history. */
export default function Flag() {
  const params = useParams<{ key: string }>();
  const key = decodeURIComponent(params.key ?? "");
  return isFlagKey(key) ? (
    <FlagView k={key} />
  ) : (
    <div className="view">
      <Link className="back" href="/admin/flags">
        ← Feature flags
      </Link>
      <ErrorBanner title="Not found" body={`No flag called ${key}.`} />
    </div>
  );
}

function FlagView({ k }: { k: FlagKey }) {
  const { me, toast, killChanged } = useAdmin();
  const { data, failed, reload } = useFlags();
  const info = FLAG_INFO[k];
  const flags = data?.view.kinds.feature_flags;
  const actions = data?.view.actions ?? [];
  const value = flags?.value[k];
  const pending = flags?.scheduled ? flagDiff(flags.value, flags.scheduled.value as FeatureFlags) : [];
  const scheduledAt = flags?.scheduled ? watDateTime(flags.scheduled.at) : null;

  const [killOpen, setKillOpen] = useState(false);
  const [killResult, setKillResult] = useState<{ text: string; cancelled: boolean } | null>(null);
  const [draft, setDraft] = useState<boolean | null>(null);
  const [reason, setReason] = useState("");
  const [step, setStep] = useState<"edit" | "review">("edit");
  const [notice, setNotice] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);

  const noun = info.kill?.noun ?? "";
  const nl = noun.toLowerCase();
  const next = draft ?? value ?? false;
  const dirty = value !== undefined && next !== value;

  const runKill = async (why: string) => {
    if (value === undefined) return;
    const on = !value;
    const r = await adminPost<{ version: number; cancelledScheduled: { version: number; effectiveFrom: string } | null }>(`/flags/${k}/kill`, { on, reason: why });
    setKillOpen(false);
    setKillResult({ text: on ? `${noun} are paused for everyone.` : `${noun} are running again.`, cancelled: r.cancelledScheduled !== null });
    toast(on ? `${noun} paused` : `${noun} running again`);
    await reload();
    killChanged?.();
  };

  const apply = async () => {
    if (!flags) return;
    try {
      await adminPost(`/config/feature_flags`, { value: { ...flags.value, [k]: next }, baseVersion: flags.version, effectiveFrom: "now", reason: reason.trim(), confirm: "CONFIRM" });
    } catch (e) {
      if (e instanceof ApiError && e.code === "CONFLICT") {
        await reload();
        setNotice(CONFLICT_LINE);
        setDraft(null);
        setStep("edit");
        return;
      }
      throw e;
    }
    toast("Flag changed");
    setDraft(null);
    setReason("");
    setStep("edit");
    await reload();
  };

  const cancelScheduled = async (why: string) => {
    await adminPost("/config/feature_flags/cancel-scheduled", { reason: why });
    setCancelOpen(false);
    toast("Scheduled change cancelled");
    await reload();
  };

  const rows = data ? historyOf(data.history, [k]) : [];
  return (
    <div className="view">
      {failed ? <ErrorBanner title="Couldn’t load this flag" body="Nothing has changed. Try again." onRetry={() => void reload()} /> : null}
      <Link className="back" href="/admin/flags">
        ← Feature flags
      </Link>
      <div className="fhead">
        <div>
          <h1>{k}</h1>
          <p>{info.desc}</p>
          <p className="small" style={{ marginTop: 6 }}>
            {info.kill ? "Kill switch. " : "On or off. "}The same for everyone.
          </p>
        </div>
      </div>

      {info.kill && value !== undefined ? (
        <>
          <section className="kill" aria-labelledby="killh">
            <div>
              <h2 id="killh">Kill switch</h2>
              <p>{info.kill.text}</p>
            </div>
            <div style={{ textAlign: "right" }}>
              <p className="state">{value ? "Paused" : "Running"}</p>
            </div>
            {actions.includes("config.kill") ? (
              <div style={{ gridColumn: "1/-1" }}>
                <button type="button" className={value ? "btn sm btn-line" : "btn sm btn-ink"} onClick={() => setKillOpen(true)}>
                  {value ? `Resume ${nl}` : `Pause ${nl} now`}
                </button>
              </div>
            ) : (
              <p className="small" style={{ gridColumn: "1/-1" }}>
                Kill switches need Owner or Operations.
              </p>
            )}
          </section>
          {killResult ? (
            <div className="done-line" role="status" style={{ flexDirection: "column", gap: 2 }}>
              <span>{killResult.text}</span>
              {killResult.cancelled ? <span>{CANCELLED_LINE}</span> : null}
            </div>
          ) : null}
          {actions.includes("config.kill") ? (
            <ConfirmInPlace
              open={killOpen}
              title={value ? `Resume ${nl}?` : `Pause ${nl} for everyone?`}
              why={
                value
                  ? `${noun} start again within 5 seconds.${scheduledAt ? ` A flag change is scheduled for ${scheduledAt}. Resuming cancels it.` : ""}`
                  : `Takes effect within 5 seconds and overrides everything else. A banner shows across the console until it is resumed. Nothing else needs confirming; this is for emergencies.${scheduledAt ? ` A flag change is scheduled for ${scheduledAt}. Pausing cancels it.` : ""}`
              }
              button={value ? `Resume ${nl}` : `Pause ${nl} now`}
              placeholder="Incident or reason, for example: provider payouts returning 502s, INC-91"
              sudo
              onConfirm={runKill}
              onCancel={() => setKillOpen(false)}
            />
          ) : null}
        </>
      ) : null}

      {!info.kill && value !== undefined ? (
        step === "review" ? (
          <div style={{ marginTop: 16 }}>
            <ReviewConfirm
              title={`Review changes to ${k}`}
              lead="Takes effect within 5 seconds of confirming."
              before={{ label: `Now, v${flags?.version ?? ""}`, value: flagWord(k, value) }}
              after={{ label: `After, v${(flags?.version ?? 0) + 1}`, value: flagWord(k, next), sub: "From the moment you confirm" }}
              reason={reason.trim()}
              impact={[flagImpact(k, next)]}
              confirmLabel="Type CONFIRM to apply"
              button="Apply changes"
              onConfirm={apply}
              onBack={() => setStep("edit")}
            />
          </div>
        ) : (
          <>
            <div className="sect">
              <h2>Value</h2>
              <span className="small">The same for everyone</span>
            </div>
            {notice ? (
              <p className="hint-err" role="alert">
                {notice}
              </p>
            ) : null}
            <div style={{ borderTop: "1px solid var(--line)", padding: "12px 0" }}>
              <div className="seg" role="group" aria-label="Value">
                {[true, false].map((v) => (
                  <button key={String(v)} type="button" aria-pressed={next === v} disabled={!actions.includes("config.flags")} onClick={() => setDraft(v)}>
                    {v ? "On" : "Off"}
                  </button>
                ))}
              </div>
            </div>
            {!actions.includes("config.flags") ? (
              <p className="small" style={{ marginTop: 16 }}>
                Viewing as {ADMIN_ROLE_LABELS[me.role]}. Changing flags needs Owner or Operations.
              </p>
            ) : (
              <>
                <label className="field" style={{ marginTop: 12, maxWidth: 520 }}>
                  <span className="small">Reason, required</span>
                  <textarea className="in" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why, with the review or incident it comes from" />
                </label>
                <div style={{ marginTop: 20, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <button type="button" className="btn sm btn-ink" disabled={!dirty || !reason.trim()} onClick={() => setStep("review")}>
                    Review changes
                  </button>
                  <button
                    type="button"
                    className="btn sm btn-quiet"
                    onClick={() => {
                      setDraft(null);
                      setReason("");
                    }}
                  >
                    Discard
                  </button>
                  <span className="small">{dirty ? "1 unsaved change" : "No changes"}</span>
                </div>
              </>
            )}
          </>
        )
      ) : null}

      {flags?.scheduled && pending.length ? (
        <div className="ro" role="note" style={{ marginTop: 16 }}>
          <p>
            A flag change is scheduled: {pending.map((p) => `${p.key} turns ${p.to ? "On" : "Off"}`).join(", ")} at {scheduledAt} WAT. Another flag change waits until it is cancelled; a kill switch cancels it.
          </p>
          {actions.includes("config.flags") ? (
            <div style={{ marginTop: 8 }}>
              <button type="button" className="btn sm btn-line" onClick={() => setCancelOpen(true)}>
                Cancel scheduled change
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      {actions.includes("config.flags") ? (
        <ConfirmInPlace
          open={cancelOpen}
          title="Cancel the scheduled flag change?"
          why="The flags stay as they are now."
          button="Cancel scheduled change"
          sudo
          onConfirm={cancelScheduled}
          onCancel={() => setCancelOpen(false)}
        />
      ) : null}

      <div className="sect">
        <h2>History</h2>
      </div>
      <Table
        free
        label={`${k} history`}
        head={
          <>
            <Th>When</Th>
            <Th>Who</Th>
            <Th>Change</Th>
            <Th>Reason</Th>
          </>
        }
      >
        {rows.length ? (
          rows.map((h) => (
            <tr key={h.version}>
              <td className="ink2">{watDateTime(h.effectiveFrom)}</td>
              <td>{h.actor}</td>
              <td>
                {h.before === null ? flagWord(k, h.after === "true") : `${flagWord(k, h.before === "true")} → ${flagWord(k, h.after === "true")}`}
              </td>
              <td className="ink2 trunc" title={h.reason}>
                {h.reason}
              </td>
            </tr>
          ))
        ) : (
          <EmptyRow cols={4} title="No changes since this flag was created" body="Changes show here with who made them and why." />
        )}
      </Table>
    </div>
  );
}
