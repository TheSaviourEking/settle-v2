"use client";

import { Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { TopBar } from "../../../../components/TopBar";
import { api, ApiError } from "../../../../lib/api";

interface Switches {
  requests: boolean;
  limits: boolean;
  statement: boolean;
}

type Key = keyof Switches;

/** Money and security messages have no switch: they are shown on, and locked. */
const ALWAYS_ON = [
  { id: "nt-money", label: "Money", line: "Payments, cash-outs and money that comes back. Always on." },
  { id: "nt-security", label: "Security", line: "New sign-ins and changes to your account. Always on." },
];

const CHOICES: { key: Key; id: string; label: string; line: string }[] = [
  { key: "requests", id: "nt-requests", label: "Requests", line: "When someone on Settle asks you for money." },
  { key: "limits", id: "nt-limits", label: "Limits", line: "When you're close to your daily limit, or reach it." },
  { key: "statement", id: "nt-statement", label: "Monthly statement", line: "What came in and went out, on the 1st of each month." },
];

/** Settings › Notifications. A switch only ever shows what the API has answered: it moves once the change is saved. */
export default function NotificationSettings() {
  const router = useRouter();
  const [switches, setSwitches] = useState<Switches>();
  const [loadError, setLoadError] = useState<string>();
  const [unsaved, setUnsaved] = useState<{ key: Key; value: boolean; message: string }>();
  const [saving, setSaving] = useState<Key>();
  const inFlight = useRef(false);

  /** The words to show, or undefined when the person has to sign in again (and is sent there). */
  const failure = useCallback(
    (e: unknown): string | undefined => {
      if (e instanceof ApiError && e.code === "UNAUTHENTICATED") {
        router.replace("/signin");
        return undefined;
      }
      return e instanceof ApiError ? e.message : "Something went wrong. Try again.";
    },
    [router],
  );

  const load = useCallback(() => {
    setLoadError(undefined);
    api<Switches>("/notifications")
      .then(setSwitches)
      .catch((e: unknown) => setLoadError(failure(e)));
  }, [failure]);

  useEffect(load, [load]);

  async function save(key: Key, value: boolean) {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(key);
    setUnsaved(undefined);
    try {
      setSwitches(await api<Switches>("/notifications", { method: "PATCH", body: JSON.stringify({ [key]: value }) }));
    } catch (e) {
      // A lost answer can follow a saved change, so ask what is saved now before saying it was not.
      const now = await api<Switches>("/notifications").catch(() => undefined);
      if (now) setSwitches(now);
      const message = now?.[key] === value ? undefined : failure(e);
      if (message) setUnsaved({ key, value, message });
    } finally {
      inFlight.current = false;
      setSaving(undefined);
    }
  }

  return (
    <Screen className="app-col">
      <TopBar back="/settings" />
      <div className="app-viewin">
        <div className="flowhead">
          <h1>Notifications</h1>
          <Link href="/settings" className="stl-btn stl-btn-quiet">
            Back
          </Link>
        </div>
        {!switches ? (
          loadError ? (
            <>
              <p role="alert" className="app-warn app-note">
                {loadError}
              </p>
              <button type="button" className="stl-btn stl-btn-line" onClick={load}>
                Try again
              </button>
            </>
          ) : (
            <p aria-live="polite">Loading</p>
          )
        ) : (
          <>
            {unsaved ? (
              <>
                <p role="alert" className="app-warn app-note">
                  {CHOICES.find((c) => c.key === unsaved.key)?.label} wasn't saved. {unsaved.message}
                </p>
                <button type="button" className="stl-btn stl-btn-line" onClick={() => void save(unsaved.key, unsaved.value)}>
                  Try again
                </button>
              </>
            ) : null}
            <div className="srows">
              {ALWAYS_ON.map((r) => (
                <div className="srow" key={r.id}>
                  <b id={r.id}>{r.label}</b>
                  <span className="s" id={`${r.id}-line`}>
                    {r.line}
                  </span>
                  <button type="button" className="tg" role="switch" aria-checked="true" aria-labelledby={r.id} aria-describedby={`${r.id}-line`} disabled />
                </div>
              ))}
              {CHOICES.map((r) => (
                <div className="srow" key={r.key}>
                  <b id={r.id}>{r.label}</b>
                  <span className="s" id={`${r.id}-line`}>
                    {r.line}
                  </span>
                  {/* aria-disabled, not disabled: a disabled button drops the keyboard's focus. */}
                  <button
                    type="button"
                    className="tg"
                    role="switch"
                    aria-checked={switches[r.key]}
                    aria-labelledby={r.id}
                    aria-describedby={`${r.id}-line`}
                    aria-busy={saving === r.key}
                    aria-disabled={saving !== undefined}
                    onClick={() => void save(r.key, !switches[r.key])}
                  />
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </Screen>
  );
}
