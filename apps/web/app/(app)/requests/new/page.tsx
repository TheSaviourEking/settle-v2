"use client";

import { Button, Field, Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { CopyButton } from "../../../../components/CopyButton";
import { useLinkOrigin } from "../../../../components/Origins";
import { TopBar } from "../../../../components/TopBar";
import { AmountField } from "../../../../components/AmountField";
import { api, ApiError, postJson } from "../../../../lib/api";
import { linkText, linkUrl } from "../../../../lib/config";
import { REQUESTS, SEND } from "../../../../lib/copy";
import { centsToMicros } from "../../../../lib/money";
import { expiresAtFor } from "../../../../lib/requests";
import { nameText, normalizeUsername, NOTE_MAX, type Person } from "../../../../lib/send";

const EXPIRY = [
  { label: "1 day", days: 1 },
  { label: "7 days", days: 7 },
  { label: "30 days", days: 30 },
  { label: "No limit", days: 0 },
] as const;

const LOOKUP_MS = 400;
const NAME = /^[a-z][a-z0-9_]{2,19}$/;

/**
 * A new request: a link anyone can pay, or one person on Settle asked by username. A link is shown to copy;
 * asking a person goes straight to Requests, since it shows in theirs.
 */
export default function NewRequest() {
  const router = useRouter();
  const site = useLinkOrigin();
  const [username, setUsername] = useState<string>();
  const [ask, setAsk] = useState(false);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Person>();
  const [missing, setMissing] = useState<string>();
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [days, setDays] = useState<number>(7);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<{ slug: string }>();
  const lookupSeq = useRef(0);

  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
      else setError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
    },
    [router],
  );

  useEffect(() => {
    api<{ username: string }>("/me")
      .then((m) => setUsername(m.username))
      .catch(fail);
  }, [fail]);

  // Who the username is, after a short pause in typing.
  useEffect(() => {
    if (!ask) return;
    const seq = ++lookupSeq.current;
    setFound(undefined);
    setMissing(undefined);
    const name = normalizeUsername(query);
    if (!NAME.test(name)) return;
    const t = setTimeout(() => {
      api<Person>(`/people/${encodeURIComponent(name)}`)
        .then((p) => seq === lookupSeq.current && setFound(p))
        .catch((e: unknown) => {
          if (seq !== lookupSeq.current) return;
          if (e instanceof ApiError && e.code === "RECIPIENT_NOT_FOUND") setMissing(SEND.noSuchUser);
          else if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
          else setMissing(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
        });
    }, LOOKUP_MS);
    return () => clearTimeout(t);
  }, [ask, query, router]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !username) return;
    setError(undefined);
    const micros = centsToMicros(amount);
    if (micros === undefined || BigInt(micros) === 0n) return setError("Enter the amount like 400 or 400.50.");
    if (ask && !found) return setError(missing ?? "Enter the username of the person to ask.");
    const expiresAt = expiresAtFor(days);
    const body = {
      amount: micros,
      ...(note.trim() ? { note: note.trim().slice(0, NOTE_MAX) } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(ask && found ? { requestFrom: found.username } : {}),
    };
    setBusy(true);
    try {
      const r = await postJson<{ id: string; slug: string }>("/links", body);
      if (ask) {
        router.push("/requests");
        return; // stays busy while the page changes
      }
      setMade({ slug: r.slug });
    } catch (err) {
      fail(err);
    }
    setBusy(false);
  }

  if (made && username) {
    return (
      <Screen className="app-col">
        <TopBar back="/requests" />
        <div className="app-viewin">
          <div className="flowhead">
            <h1>Your request</h1>
          </div>
          <p className="small">Send this link. It opens your page with the amount and note filled in.</p>
          <p className="req-lk" data-testid="created-link">
            {linkText(site, username, made.slug)}
          </p>
          <div className="btns">
            <CopyButton text={linkUrl(site, username, made.slug)} />
            <Link href="/requests" className="stl-btn stl-btn-line">
              Done
            </Link>
          </div>
        </div>
      </Screen>
    );
  }

  const submitLabel = ask ? (found ? `Ask ${nameText(found.displayName)}` : "Ask") : "Create link";

  return (
    <Screen className="app-col">
      <TopBar back="/requests" />
      <form className="app-viewin" onSubmit={(e) => void submit(e)} noValidate>
        <div className="flowhead">
          <h1>Request</h1>
          <Link href="/home" className="stl-btn stl-btn-quiet">
            Cancel
          </Link>
        </div>
        <div className="opts who" role="radiogroup" aria-label="Who can pay">
          {[
            { on: false, label: "Anyone with the link can pay it" },
            { on: true, label: "Ask someone on Settle" },
          ].map((o) => (
            <button
              key={o.label}
              type="button"
              className="opt"
              role="radio"
              aria-checked={ask === o.on}
              onClick={() => {
                setAsk(o.on);
                setError(undefined);
              }}
            >
              <span>{o.label}</span>
              <span className="rd" aria-hidden="true" />
            </button>
          ))}
        </div>
        {ask ? (
          <>
            <label className={`uname${missing ? " err" : ""}`}>
              <span aria-hidden="true">@</span>
              <input
                name="username"
                placeholder="username"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                autoFocus
                aria-label="Username to ask"
                aria-describedby="ask-help"
                aria-invalid={missing ? true : undefined}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <p className={`help${missing ? " err" : ""}`} id="ask-help" aria-live="polite">
              {missing ? (
                missing
              ) : found ? (
                <>
                  <b>{found.displayName}</b>, verified. {REQUESTS.askedOnly}
                </>
              ) : (
                ""
              )}
            </p>
          </>
        ) : null}
        <AmountField
          value={amount}
          onChange={(e) => {
            setAmount(e.target.value);
            setError(undefined);
          }}
          hint="In dollars."
        />
        <Field label="What's it for?" name="note" autoComplete="off" maxLength={NOTE_MAX} value={note} onChange={(e) => setNote(e.target.value)} />
        <p className="small" id="exp-label">
          Link works for
        </p>
        <div className="app-exp" role="group" aria-labelledby="exp-label">
          {EXPIRY.map((x) => (
            <button key={x.label} type="button" aria-pressed={days === x.days} className="stl-seg-btn" onClick={() => setDays(x.days)}>
              {x.label}
            </button>
          ))}
        </div>
        {error ? (
          <p role="alert" className="app-warn app-note">
            {error}
          </p>
        ) : null}
        <div className="su-foot">
          <Button type="submit" block className="btn-name" disabled={busy || !username}>
            {submitLabel}
          </Button>
        </div>
      </form>
    </Screen>
  );
}
