"use client";

import { Button, Field, Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { ApiError, postJson } from "../lib/api";
import { usernameRule, writeFlow } from "../lib/flow";
import { NEXT, returnPath } from "../lib/returnTo";
import { keepWanted } from "../lib/site";
import { TopBar } from "./TopBar";

type Verified = { kind: "session" } | { kind: "signup"; ticket: string };

const COPY = {
  signin: {
    title: "Welcome back",
    lede: "Use the email you signed up with. We'll send you a code.",
    progress: undefined,
  },
  signup: {
    title: "Your email",
    lede: "We'll send a 6-digit code here to check it's yours. Your receipts come here too.",
    progress: 25,
  },
} as const;

/**
 * Email, then the 6-digit code. Both sign-in and sign-up start here; the API decides which one it is. Sign-in also
 * offers account recovery (/recover), for someone who lost the email or phone on their account.
 */
export function CodeFlow({ mode }: { mode: "signin" | "signup" }) {
  const router = useRouter();
  const copy = COPY[mode];
  const [step, setStep] = useState<"contact" | "code">("contact");
  const [contact, setContact] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const [info, setInfo] = useState<string>();
  const [busy, setBusy] = useState(false);

  // The name picked on the public site arrives after the "#": it is kept for the username step and taken off the address.
  useEffect(() => {
    const name = /^#name=([a-z0-9_]+)$/.exec(window.location.hash)?.[1];
    if (mode !== "signup" || !name || usernameRule(name)) return;
    keepWanted(name);
    window.history.replaceState(window.history.state, "", window.location.pathname);
  }, [mode]);

  const fail = (e: unknown) => setError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");

  async function sendCode(e?: FormEvent, resend = false) {
    e?.preventDefault();
    if (busy) return;
    const value = contact.trim();
    if (!value) return setError("Enter your email.");
    setBusy(true);
    setError(undefined);
    setInfo(undefined);
    try {
      await postJson("/auth/code", { contact: value });
      setContact(value);
      setStep("code");
      if (resend) setInfo("Sent again. Check your email.");
    } catch (err) {
      if (err instanceof ApiError && err.code === "PROVIDER_UNAVAILABLE") {
        setError("We couldn't send your code just now. Try again in a minute.");
      } else fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function verify(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (code.length !== 6) return setError("Enter the 6 digits from your email.");
    setBusy(true);
    setError(undefined);
    setInfo(undefined);
    try {
      const r = await postJson<Verified>("/auth/verify", { contact, code });
      if (r.kind === "session") {
        // The address still holds it: the code step is on the same page.
        router.replace(returnPath(new URLSearchParams(window.location.search).get(NEXT)));
      } else {
        // The ticket lives in this tab for this flow only.
        writeFlow({ contact, ticket: r.ticket });
        router.push("/signup/bank");
      }
    } catch (err) {
      fail(err); // the code stays in the field
      setBusy(false);
    }
  }

  const progress = copy.progress === undefined ? undefined : step === "code" ? 50 : copy.progress;

  return (
    <Screen className="app-col">
      <TopBar back="/" />
      <div className="su app-viewin" key={step}>
        {progress === undefined ? (
          <div className="su-gap" />
        ) : (
          <div className="su-prog" aria-hidden="true">
            <i style={{ width: `${progress}%` }} />
          </div>
        )}
        {step === "contact" ? (
          <form onSubmit={(e) => void sendCode(e)} noValidate>
            <h1 className="title">{copy.title}</h1>
            <p className="lede">{copy.lede}</p>
            <Field
              label="Email"
              type="email"
              name="email"
              autoComplete="email"
              inputMode="email"
              placeholder="you@example.com"
              spellCheck={false}
              autoCapitalize="off"
              autoFocus
              value={contact}
              onChange={(e) => {
                setContact(e.target.value);
                setError(undefined);
              }}
              {...(error ? { error } : {})}
            />
            <div className="su-foot">
              <Button type="submit" block disabled={busy}>
                Send me a code
              </Button>
              {mode === "signin" ? (
                <Link href="/recover" className="stl-btn stl-btn-quiet">
                  Lost your phone or email?
                </Link>
              ) : null}
            </div>
          </form>
        ) : (
          <form onSubmit={(e) => void verify(e)} noValidate>
            <h1 className="title">Check your email</h1>
            <p className="lede">
              We sent a 6-digit code to <b>{contact}</b>.
            </p>
            <Field
              className="app-code"
              label="6-digit code"
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="······"
              autoFocus
              value={code}
              onChange={(e) => {
                setCode(e.target.value.replace(/\D/g, ""));
                setError(undefined);
              }}
              {...(error ? { error } : info ? { hint: info } : {})}
            />
            <div className="su-foot">
              <Button type="submit" block disabled={busy}>
                Continue
              </Button>
              <Button variant="quiet" disabled={busy} onClick={() => void sendCode(undefined, true)}>
                Send a new code
              </Button>
              <Button
                variant="quiet"
                onClick={() => {
                  setStep("contact");
                  setCode("");
                  setError(undefined);
                  setInfo(undefined);
                }}
              >
                Use a different email
              </Button>
              {mode === "signin" ? (
                <Link href="/recover" className="stl-btn stl-btn-quiet">
                  Can&apos;t get your code?
                </Link>
              ) : null}
            </div>
          </form>
        )}
      </div>
    </Screen>
  );
}
