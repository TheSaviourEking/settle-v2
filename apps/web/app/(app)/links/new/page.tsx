"use client";

import { Button, Field, Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { CopyButton } from "../../../../components/CopyButton";
import { TopBar } from "../../../../components/TopBar";
import { api, ApiError, postJson } from "../../../../lib/api";
import { linkText, linkUrl } from "../../../../lib/config";
import { dollarsToMicros } from "../../../../lib/money";

const EXPIRY = [
  { label: "1 day", days: 1 },
  { label: "7 days", days: 7 },
  { label: "30 days", days: 30 },
  { label: "No limit", days: 0 },
] as const;

export default function NewLink() {
  const router = useRouter();
  const [username, setUsername] = useState<string>();
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [days, setDays] = useState<number>(7);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<{ slug: string }>();

  useEffect(() => {
    api<{ username: string }>("/me")
      .then((m) => setUsername(m.username))
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
      });
  }, [router]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !username) return;
    setError(undefined);
    const body: { amount?: string; note?: string; expiresAt?: string } = {};
    if (amount.trim()) {
      const micros = dollarsToMicros(amount);
      if (micros === undefined) return setError("Enter the amount like 400 or 400.50.");
      body.amount = micros;
    }
    if (note.trim()) body.note = note.trim();
    if (days > 0) body.expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();
    setBusy(true);
    try {
      const r = await postJson<{ id: string; slug: string }>("/links", body);
      setMade({ slug: r.slug });
    } catch (err) {
      if (err instanceof ApiError && err.code === "UNAUTHENTICATED") router.replace("/signin");
      else setError(err instanceof ApiError ? err.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (made && username) {
    return (
      <Screen className="app-col">
        <TopBar back="/links" />
        <div className="app-viewin">
          <div className="flowhead">
            <h1>Your link</h1>
          </div>
          <p className="small">Send this link. It opens your page with the amount and note filled in.</p>
          <p className="req-lk" data-testid="created-link">
            {linkText(username, made.slug)}
          </p>
          <div className="btns">
            <CopyButton text={linkUrl(username, made.slug)} />
            <Link href="/links" className="stl-btn stl-btn-line">
              Done
            </Link>
          </div>
        </div>
      </Screen>
    );
  }

  return (
    <Screen className="app-col">
      <TopBar back="/links" />
      <form className="app-viewin" onSubmit={(e) => void submit(e)} noValidate>
        <div className="flowhead">
          <h1>New link</h1>
        </div>
        <p className="small">Anyone with the link can pay it.</p>
        <Field label="Amount" inputMode="decimal" autoComplete="off" placeholder="Any amount" value={amount} onChange={(e) => setAmount(e.target.value)} hint="In dollars. Leave empty to let the payer choose." />
        <Field label="What's it for?" autoComplete="off" value={note} onChange={(e) => setNote(e.target.value)} />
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
          <Button type="submit" block disabled={busy || !username}>
            Create link
          </Button>
        </div>
      </form>
    </Screen>
  );
}
