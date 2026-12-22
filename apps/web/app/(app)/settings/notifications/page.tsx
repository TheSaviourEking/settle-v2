"use client";

import { Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { TopBar } from "../../../../components/TopBar";
import { api, ApiError } from "../../../../lib/api";
import { noEmailText, readDevice, syncPush, turnOffPush, turnOnPush, type PushSettings, type PushState } from "../../../../lib/push";

interface Settings extends PushSettings {
  requests: boolean;
  limits: boolean;
  statement: boolean;
  hideAmounts: boolean;
  hasEmail: boolean;
}

type Key = "requests" | "limits" | "statement" | "hideAmounts";
/** A saved switch, or the one for this device's notifications. */
type Switch = Key | "device";

/** Money and security messages have no switch: they are shown on, and locked. */
function alwaysOn(current: { hasEmail: boolean; pushKey?: unknown }) {
  // A new sign-in is told by email and push only: without an email, only a device with notifications on hears.
  const security = current.hasEmail
    ? "New sign-ins and changes to your account."
    : current.pushKey
      ? "Changes to your account. New sign-ins show on devices with notifications on."
      : "Changes to your account.";
  return [
    { id: "nt-money", label: "Money", line: "Payments, cash-outs and money that comes back. Always on." },
    { id: "nt-security", label: "Security", line: `${security} Always on.` },
  ];
}

type Choice = { key: Key; id: string; label: string; line: string };

const CHOICES: Choice[] = [
  { key: "requests", id: "nt-requests", label: "Requests", line: "When someone on Settle asks you for money." },
  { key: "limits", id: "nt-limits", label: "Limits", line: "When you reach your daily limit, or something would go over it." },
  { key: "statement", id: "nt-statement", label: "Monthly statement", line: "What came in and went out, on the 1st of each month." },
];

/** The "close to your limit" notice is a push only, so the line promises it only to devices with notifications on. */
const CLOSE_TOO = "Devices with notifications on also hear when you're close.";

const HIDE: Choice = { key: "hideAmounts", id: "nt-hide", label: "Hide amounts on the lock screen", line: "Notifications say you were paid, not who paid or how much. Your statement email leaves its amounts out too." };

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
  const [device, setDevice] = useState<PushState>("none");
  const [host, setHost] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [unknown, setUnknown] = useState<Switch>();
  const [unsaved, setUnsaved] = useState<{ key: Key; value: boolean; message: string }>();
  const [deviceError, setDeviceError] = useState<string>();
  const [saving, setSaving] = useState<Switch>();
  const inFlight = useRef(false);
  const retry = useRef<HTMLButtonElement>(null);
  const toggles = useRef<Partial<Record<Switch, HTMLButtonElement | null>>>({});
  /** The switch to focus once the switches are back on the page: the button that brought them back is gone by then. */
  const refocus = useRef<Switch>(undefined);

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

  /** The settings and this device's state together, so the page is never drawn with half of it. */
  const show = useCallback(async (next: Settings) => {
    const state = await readDevice(next);
    setSettings(next);
    setDevice(state);
    return state;
  }, []);

  // What is on screen stays until the answer: a retry button that left would drop the keyboard's focus.
  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    try {
      // First, so that the switch is drawn as this device will stand.
      await syncPush();
      await show(await read());
      setLoadError(undefined);
      setUnknown(undefined);
    } catch (e) {
      setLoadError(failure(e));
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, [failure, show]);

  useEffect(() => {
    setHost(window.location.host);
    void load();
  }, [load]);

  // Someone who has just allowed notifications in the browser's settings comes back to this tab.
  useEffect(() => {
    if (!settings) return;
    const again = () => {
      if (document.visibilityState === "visible" && !inFlight.current) void readDevice(settings).then(setDevice);
    };
    document.addEventListener("visibilitychange", again);
    return () => document.removeEventListener("visibilitychange", again);
  }, [settings]);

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
    setDeviceError(undefined);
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

  async function toggleDevice() {
    const key = settings?.pushKey;
    const owner = settings?.pushOwner;
    if (inFlight.current || !key || !owner) return;
    const on = device !== "on";
    inFlight.current = true;
    setSaving("device");
    setUnsaved(undefined);
    setDeviceError(undefined);
    let message: string | undefined;
    try {
      // Nothing is awaited before this: the browser asks for permission only on the press itself.
      await (on ? turnOnPush(key, owner) : turnOffPush());
    } catch (e) {
      message = failure(e);
    }
    try {
      const state = await show(await read());
      if (message && state !== (on ? "on" : "off")) setDeviceError(`Notifications weren't turned ${on ? "on" : "off"}. ${message}`);
    } catch (e) {
      if (failure(e) !== undefined) {
        setSettings(undefined);
        setLoadError(undefined);
        setUnknown("device");
      }
    } finally {
      inFlight.current = false;
      setSaving(undefined);
    }
  }

  const label = (key: Key) => [...CHOICES, HIDE].find((c) => c.key === key)?.label;
  const problem = !unknown
    ? loadError
    : unknown === "device"
      ? "We couldn't check whether notifications are on for this device. Reload your settings to see."
      : `We couldn't check whether ${label(unknown)} was saved. Reload your settings to see.`;

  /** One saved switch. */
  const choice = (r: Choice, current: Settings) => (
    <div className="srow" key={r.key}>
      <b id={r.id}>{r.label}</b>
      <span className="s" id={`${r.id}-line`}>
        {r.key === "limits" && current.pushKey ? `${r.line} ${CLOSE_TOO}` : r.line}
      </span>
      {/* aria-disabled, not disabled: a disabled button drops the keyboard's focus. */}
      <button
        ref={(el) => {
          toggles.current[r.key] = el;
        }}
        type="button"
        className="tg"
        role="switch"
        aria-checked={current[r.key]}
        aria-labelledby={r.id}
        aria-describedby={`${r.id}-line`}
        aria-busy={saving === r.key}
        aria-disabled={saving !== undefined}
        onClick={() => void save(r.key, !current[r.key])}
      />
    </div>
  );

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
                aria-busy={loading}
                aria-disabled={loading}
                onClick={() => {
                  refocus.current = unknown ?? "requests";
                  void load();
                }}
              >
                {unknown ? "Reload settings" : "Try again"}
              </button>
              <p role="status" className="small">
                {loading ? "Loading" : ""}
              </p>
            </>
          ) : (
            <p aria-live="polite">Loading</p>
          )
        ) : (
          <>
            {settings.hasEmail === false ? <p className="app-note">{noEmailText(device, settings.pushKey !== null, settings.requests)}</p> : null}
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
              {alwaysOn(settings).map((r) => (
                <div className="srow" key={r.id}>
                  <b id={r.id}>{r.label}</b>
                  <span className="s" id={`${r.id}-line`}>
                    {r.line}
                  </span>
                  <button type="button" className="tg" role="switch" aria-checked="true" aria-labelledby={r.id} aria-describedby={`${r.id}-line`} disabled />
                </div>
              ))}
              {CHOICES.map((r) => choice(r, settings))}
              {/* It covers every device and the statement email, so a browser without push shows it too. */}
              {device === "none" && (settings.pushKey !== null || settings.hideAmounts) ? choice(HIDE, settings) : null}
            </div>
            {device !== "none" ? (
              <>
                <h2 className="st-h">Notifications on this device</h2>
                {deviceError ? (
                  <p role="alert" className="app-warn app-note">
                    {deviceError}
                  </p>
                ) : null}
                <div className="srows">
                  {device === "blocked" ? (
                    <div className="ntmsg">
                      <b>Blocked in this browser</b>
                      <p>Allow notifications for {host} in your browser's settings, then come back here.</p>
                    </div>
                  ) : device === "iphone" ? (
                    <div className="ntmsg">
                      <b>Add Settle to your home screen first</b>
                      <p>iPhone only shows notifications from apps on your home screen.</p>
                      <ol className="ntsteps">
                        <li>
                          In Safari, press <b>Share</b>.
                        </li>
                        <li>
                          Choose <b>Add to Home Screen</b>.
                        </li>
                        <li>Open Settle from your home screen and come back to this page.</li>
                      </ol>
                    </div>
                  ) : (
                    <div className="srow">
                      <b id="nt-device">On this device</b>
                      <span className="s" id="nt-device-line">
                        {device === "on" ? "You'll get a notification when money arrives." : "Get a notification when money arrives."}
                      </span>
                      <button
                        ref={(el) => {
                          toggles.current.device = el;
                        }}
                        type="button"
                        className="tg"
                        role="switch"
                        aria-checked={device === "on"}
                        aria-labelledby="nt-device"
                        aria-describedby="nt-device-line"
                        aria-busy={saving === "device"}
                        aria-disabled={saving !== undefined}
                        onClick={() => void toggleDevice()}
                      />
                    </div>
                  )}
                  {choice(HIDE, settings)}
                </div>
              </>
            ) : null}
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
