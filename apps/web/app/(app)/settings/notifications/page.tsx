"use client";

import { Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { TopBar } from "../../../../components/TopBar";
import { api, ApiError } from "../../../../lib/api";

interface Settings {
  requests: boolean;
  limits: boolean;
  statement: boolean;
  hasEmail: boolean;
}

type Key = "requests" | "limits" | "statement";

/** Money and security messages have no switch: they are shown on, and locked. */
const ALWAYS_ON = [
  { id: "nt-money", label: "Money", line: "Payments, cash-outs and money that comes back. Always on." },
  { id: "nt-security", label: "Security", line: "New sign-ins and changes to your account. Always on." },
];

const CHOICES: { key: Key; id: string; label: string; line: string }[] = [
  { key: "requests", id: "nt-requests", label: "Requests", line: "When someone on Settle asks you for money." },
  { key: "limits", id: "nt-limits", label: "Limits", line: "When you reach your daily limit, or something would go over it." },
  { key: "statement", id: "nt-statement", label: "Monthly statement", line: "What came in and went out, on the 1st of each month." },
];

/** A request that has had no answer by now is given up on, so the page never stays waiting. */
const TIMEOUT_MS = 10_000;

const read = () => api<Settings>("/notifications", { signal: AbortSignal.timeout(TIMEOUT_MS) });

/**
 * Settings › Notifications. A switch only ever shows what the API has answered. When a save's outcome can't be found
 * out, no switch is shown until the settings are read again.
 */
export default function NotificationSettings() {
  const router = useRouter();
  const [settings, setSettings] = useState<Settings>();
  const [loadError, setLoadError] = useState<string>();
  const [unknown, setUnknown] = useState<Key>();
  const [unsaved, setUnsaved] = useState<{ key: Key; value: boolean; message: string }>();
  const [saving, setSaving] = useState<Key>();
  const inFlight = useRef(false);
  const retry = useRef<HTMLButtonElement>(null);
  const toggles = useRef<Partial<Record<Key, HTMLButtonElement | null>>>({});
  /** The switch to focus once the switches are back on the page: the button that brought them back is gone by then. */
  const refocus = useRef<Key>(undefined);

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

  // What is on screen stays until the answer: a retry button that left would drop the keyboard's focus.
  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      setSettings(await read());
      setLoadError(undefined);
      setUnknown(undefined);
    } catch (e) {
      setLoadError(failure(e));
    } finally {
      inFlight.current = false;
    }
  }, [failure]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (unknown) retry.current?.focus();
  }, [unknown]);

  useEffect(() => {
    if (!settings || !refocus.current) return;
    toggles.current[refocus.current]?.focus();
    refocus.current = undefined;
  }, [settings]);

  async function save(key: Key, value: boolean) {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(key);
    setUnsaved(undefined);
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    try {
      setSettings(await api<Settings>("/notifications", { method: "PATCH", body: JSON.stringify({ [key]: value }), signal }));
    } catch (e) {
      // A lost answer can follow a saved change, so ask what is saved now before saying it was not. A save that was
      // given up on may still be on its way, so a read then would prove nothing.
      const now = signal.aborted ? undefined : await read().catch(() => undefined);
      if (now) {
        setSettings(now);
        const message = now[key] === value ? undefined : failure(e);
        if (message) setUnsaved({ key, value, message });
      } else if (failure(e) !== undefined) {
        setSettings(undefined);
        setLoadError(undefined);
        setUnknown(key);
      }
    } finally {
      inFlight.current = false;
      setSaving(undefined);
    }
  }

  const label = (key: Key) => CHOICES.find((c) => c.key === key)?.label;
  const problem = unknown ? `We couldn't check whether ${label(unknown)} was saved. Reload your settings to see.` : loadError;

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
        {!settings ? (
          problem ? (
            <>
              <p role="alert" className="app-warn app-note">
                {problem}
              </p>
              <button
                ref={retry}
                type="button"
                className="stl-btn stl-btn-line"
                onClick={() => {
                  refocus.current = unknown ?? "requests";
                  void load();
                }}
              >
                {unknown ? "Reload settings" : "Try again"}
              </button>
            </>
          ) : (
            <p aria-live="polite">Loading</p>
          )
        ) : (
          <>
            {settings.hasEmail === false ? <p className="app-note">These go to your email, and your account doesn't have one yet. Some security notices still come by text message.</p> : null}
            {unsaved ? (
              <>
                <p role="alert" className="app-warn app-note">
                  {label(unsaved.key)} wasn't saved. {unsaved.message}
                </p>
                <button
                  type="button"
                  className="stl-btn stl-btn-line"
                  onClick={() => {
                    // This button goes as the save starts.
                    toggles.current[unsaved.key]?.focus();
                    void save(unsaved.key, unsaved.value);
                  }}
                >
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
                    ref={(el) => {
                      toggles.current[r.key] = el;
                    }}
                    type="button"
                    className="tg"
                    role="switch"
                    aria-checked={settings[r.key]}
                    aria-labelledby={r.id}
                    aria-describedby={`${r.id}-line`}
                    aria-busy={saving === r.key}
                    aria-disabled={saving !== undefined}
                    onClick={() => void save(r.key, !settings[r.key])}
                  />
                </div>
              ))}
            </div>
            {/* Always here, so that its words are announced when they change. */}
            <p role="status" className="small">
              {saving ? "Saving" : ""}
            </p>
          </>
        )}
      </div>
    </Screen>
  );
}
