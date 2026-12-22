"use client";

import { Button, Coin, Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { useLinkOrigin } from "../../../components/Origins";
import { TopBar } from "../../../components/TopBar";
import { api, ApiError, postJson } from "../../../lib/api";
import { linkText } from "../../../lib/config";
import { clearFlow, readFlow, usernameRule, type SignupFlow } from "../../../lib/flow";
import { readWanted } from "../../../lib/site";

type Status = "idle" | "invalid" | "checking" | "free" | "taken";

const TAKEN = "That username is taken";

export default function UsernameStep() {
  const router = useRouter();
  const site = useLinkOrigin();
  const inputId = useId();
  const noteId = useId();
  const [flow, setFlow] = useState<SignupFlow>();
  const [value, setValue] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const [submitError, setSubmitError] = useState<string>();
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const latest = useRef(0);

  useEffect(() => {
    const f = readFlow();
    if (!f?.ticket) router.replace("/signup");
    else if (!f.bankCode || !f.accountNumber) router.replace("/signup/bank");
    else {
      setFlow(f);
      setValue((typed) => typed || readWanted()); // the name picked on the landing page
    }
  }, [router]);

  // Check availability once typing pauses; only the latest answer is used.
  useEffect(() => {
    const ticket = ++latest.current;
    setSubmitError(undefined);
    if (value === "") return setStatus("idle");
    if (usernameRule(value)) return setStatus("invalid");
    setStatus("checking");
    const timer = setTimeout(() => {
      api<{ available: boolean }>(`/username/${encodeURIComponent(value)}/available`)
        .then((r) => {
          if (latest.current === ticket) setStatus(r.available ? "free" : "taken");
        })
        .catch((e: unknown) => {
          if (latest.current !== ticket) return;
          setStatus("idle");
          setSubmitError(e instanceof ApiError ? e.message : "We couldn't check that name. Try again.");
        });
    }, 350);
    return () => clearTimeout(timer);
  }, [value]);

  async function submit() {
    if (!flow?.bankCode || !flow.accountNumber || status !== "free" || busy) return;
    setBusy(true);
    setSubmitError(undefined);
    try {
      await postJson("/signup", {
        ticket: flow.ticket,
        username: value,
        bankCode: flow.bankCode,
        accountNumber: flow.accountNumber,
      });
      clearFlow();
      router.replace("/home");
    } catch (e) {
      if (e instanceof ApiError && e.code === "USERNAME_TAKEN") setStatus("taken");
      else {
        if (e instanceof ApiError && e.code === "CODE_INVALID") setExpired(true);
        setSubmitError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
      }
      setBusy(false);
    }
  }

  const bad = status === "taken" || status === "invalid" || submitError !== undefined;
  const note =
    submitError ??
    (status === "taken"
      ? TAKEN
      : status === "invalid"
        ? usernameRule(value)
        : status === "checking"
          ? "Checking"
          : status === "free"
            ? `${linkText(site, value)} is free. It's yours if you want it.`
            : "3 to 20 letters, numbers or underscores.");

  return (
    <Screen className="app-col">
      <TopBar back="/signup/bank" />
      <div className="su app-viewin">
        <div className="su-prog" aria-hidden="true">
          <i style={{ width: "100%" }} />
        </div>
        <div className="un-stage">
          <div role="img" aria-label="Your mark, drawn from your name">
            <Coin seed={value || "settle"} size={184} flip={false} />
          </div>
          <p className="un-why">Your mark is drawn from your name. Nobody else has this one.</p>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          noValidate
        >
          <h1 className="title">Choose your username</h1>
          <div className="stl-field" style={{ marginTop: 12 }}>
            <label className="stl-field-label" htmlFor={inputId}>
              Username
            </label>
            <div className={bad ? "app-prefixed bad" : "app-prefixed"}>
              <span className="pre" aria-hidden="true">
                {linkText(site, "")}
              </span>
              <input
                id={inputId}
                name="username"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                maxLength={20}
                autoFocus
                aria-invalid={bad || undefined}
                aria-describedby={noteId}
                value={value}
                onChange={(e) => setValue(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ""))}
              />
            </div>
          </div>
          <p id={noteId} className={bad ? "app-note app-warn" : "app-note"} aria-live="polite">
            {note}
            {expired ? (
              <>
                {" "}
                <Link href="/signup">Start again</Link>
              </>
            ) : null}
          </p>
          <div className="su-foot">
            <Button type="submit" block disabled={status !== "free" || busy}>
              Continue
            </Button>
          </div>
        </form>
      </div>
    </Screen>
  );
}
