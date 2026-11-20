"use client";

import { Button, Field, Mark, Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { TopBar } from "../../../components/TopBar";
import { api, ApiError, postJson } from "../../../lib/api";
import { unlockTime, usdText, type CashoutOptions } from "../../../lib/cashout";
import { SEND } from "../../../lib/copy";
import { centsToMicros } from "../../../lib/money";
import {
  firstName,
  normalizeUsername,
  remainingMicros,
  sendErrorMessage,
  whenRecent,
  type Person,
  type RecentPerson,
  type SendQuote,
} from "../../../lib/send";

type Step = "pick" | "amount" | "confirm" | "code";

const LOOKUP_MS = 400;
const NOTE_MAX = 500;

const NAME = /^[a-z][a-z0-9_]{2,19}$/;

function SendFlow() {
  const router = useRouter();
  const params = useSearchParams();
  const prefill = useRef({ to: params.get("to") ?? "", amount: params.get("amount") ?? "", note: params.get("note") ?? "", request: params.get("request") ?? "" });
  const [step, setStep] = useState<Step>("pick");
  const [query, setQuery] = useState(prefill.current.to);
  const [found, setFound] = useState<Person>();
  const [missing, setMissing] = useState<string>();
  const [help, setHelp] = useState<string>();
  const [recent, setRecent] = useState<RecentPerson[]>();
  const [options, setOptions] = useState<CashoutOptions>();
  const [person, setPerson] = useState<Person>();
  const [amount, setAmount] = useState(prefill.current.amount);
  const [note, setNote] = useState(prefill.current.note);
  const [quote, setQuote] = useState<SendQuote>();
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState(false);
  const confirming = useRef(false);
  const lookupSeq = useRef(0);

  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.code === "UNAUTHENTICATED") return router.replace("/signin");
      setError(e instanceof ApiError ? sendErrorMessage(e.code, e.detail, e.message) : "Something went wrong. Try again.");
    },
    [router],
  );

  useEffect(() => {
    api<{ people: RecentPerson[] }>("/people/recent")
      .then((r) => setRecent(r.people))
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
        else setRecent([]);
      });
    api<CashoutOptions>("/cashout/options")
      .then(setOptions)
      .catch(() => {});
  }, [router]);

  /** Who a username is. Resolves to the person, or undefined with the reason on screen. */
  const lookup = useCallback(
    async (raw: string): Promise<Person | undefined> => {
      const name = normalizeUsername(raw);
      const seq = ++lookupSeq.current;
      setFound(undefined);
      setMissing(undefined);
      setHelp(undefined);
      if (!NAME.test(name)) return undefined;
      try {
        const p = await api<Person>(`/people/${encodeURIComponent(name)}`);
        if (seq === lookupSeq.current) setFound(p);
        return p;
      } catch (e) {
        if (seq !== lookupSeq.current) return undefined;
        if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
        else if (e instanceof ApiError && e.code === "RECIPIENT_NOT_FOUND") setMissing(SEND.noSuchUser);
        else setHelp(e instanceof ApiError ? sendErrorMessage(e.code, e.detail, e.message) : "Something went wrong. Try again.");
        return undefined;
      }
    },
    [router],
  );

  // Typing looks the name up after a short pause; the pick screen shows who it is as soon as it is known.
  useEffect(() => {
    if (step !== "pick") return;
    const t = setTimeout(() => void lookup(query), LOOKUP_MS);
    return () => clearTimeout(t);
  }, [query, step, lookup]);

  // A request (or a link from elsewhere) names who to pay: go straight to the amount.
  const prefilled = useRef(false);
  useEffect(() => {
    if (prefilled.current || !prefill.current.to) return;
    prefilled.current = true;
    void lookup(prefill.current.to).then((p) => {
      if (p) {
        setPerson(p);
        setStep("amount");
      }
    });
  }, [lookup]);

  const choose = (p: Person) => {
    setPerson(p);
    setError(undefined);
    setStep("amount");
  };

  const chooseRecent = async (r: RecentPerson) => {
    const p = await lookup(r.username);
    if (p) choose(p);
  };

  const micros = centsToMicros(amount);
  const locked = options?.moneyOutLockedUntil ? unlockTime(options.moneyOutLockedUntil) : undefined;

  async function toConfirm(e: FormEvent) {
    e.preventDefault();
    if (busy || !person) return;
    setError(undefined);
    if (micros === undefined || BigInt(micros) === 0n) return setError("Enter the amount like 50 or 50.25.");
    if (options && BigInt(micros) > BigInt(remainingMicros(options.dailyUsd, options.usedTodayUsd))) {
      return setError(sendErrorMessage("LIMIT_EXCEEDED", { remainingUsd: remainingMicros(options.dailyUsd, options.usedTodayUsd) }, ""));
    }
    setBusy(true);
    try {
      const q = await postJson<SendQuote>("/sends/quotes", {
        username: person.username,
        amount: micros,
        ...(note.trim() ? { note: note.trim().slice(0, NOTE_MAX) } : {}),
        ...(prefill.current.request ? { linkId: prefill.current.request } : {}),
      });
      setQuote(q);
      setCode("");
      setStep("confirm");
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function toCode() {
    if (busy || !quote) return;
    setBusy(true);
    setError(undefined);
    try {
      await postJson("/step-up/code", { purpose: "send", subjectId: quote.quoteId });
      setNotice(undefined);
      setStep("code");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }

  async function resend() {
    if (busy || !quote) return;
    setBusy(true);
    setError(undefined);
    try {
      await postJson("/step-up/code", { purpose: "send", subjectId: quote.quoteId });
      setNotice("Sent again.");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }

  async function send(e: FormEvent) {
    e.preventDefault();
    if (confirming.current || busy || !quote) return;
    if (code.length !== 6) return setError("Enter the 6 digits we sent you.");
    confirming.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const t = await postJson<{ serial: string }>("/sends", { quoteId: quote.quoteId, code });
      router.replace(`/activity/${t.serial}`);
      return; // stays "in flight" while the page changes: a second tap does nothing
    } catch (err) {
      if (err instanceof ApiError && err.code === "QUOTE_EXPIRED") {
        // The network cost is looked at again: back to the amount for a fresh quote.
        setQuote(undefined);
        setStep("amount");
        setError("The network cost may have changed. Check the amount and continue for a new one.");
      } else fail(err); // the code stays in the field
    }
    confirming.current = false;
    setBusy(false);
  }

  const sendLabel = quote ? `Send ${usdText(quote.amount)}` : "Send";

  if (step === "code" && quote) {
    return (
      <Screen className="app-col">
        <TopBar />
        <form className="app-viewin" key="code" onSubmit={(e) => void send(e)} noValidate>
          <div className="flowhead">
            <h1>Confirm it's you</h1>
            <button type="button" className="stl-btn stl-btn-quiet" onClick={() => setStep("confirm")}>
              Back
            </button>
          </div>
          <p className="lede">Enter the 6-digit code we just sent you.</p>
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
            {...(error ? { error } : notice ? { hint: notice } : {})}
          />
          <div className="su-foot">
            <Button type="submit" block disabled={busy}>
              {sendLabel}
            </Button>
            <Button variant="quiet" disabled={busy} onClick={() => void resend()}>
              Send a new code
            </Button>
          </div>
        </form>
      </Screen>
    );
  }

  if (step === "confirm" && quote) {
    return (
      <Screen className="app-col">
        <TopBar />
        <div className="app-viewin" key="confirm">
          <div className="flowhead">
            <h1>Confirm</h1>
            <button type="button" className="stl-btn stl-btn-quiet" onClick={() => setStep("amount")}>
              Edit
            </button>
          </div>
          <p className="lede sendto">
            <Mark seed={quote.recipient.username} size={44} framed />
            <span>
              You send <b>{quote.recipient.displayName}</b>
            </span>
          </p>
          <p className="co-big" data-testid="send-amount">
            {quote.display.amount}
          </p>
          <dl className="kv">
            <div>
              <dt>To</dt>
              <dd>@{quote.recipient.username}, verified</dd>
            </div>
            {note.trim() ? (
              <div>
                <dt>For</dt>
                <dd>{note.trim()}</dd>
              </div>
            ) : null}
            <div>
              <dt>Network cost</dt>
              <dd data-testid="network-cost">{quote.display.networkCost}</dd>
            </div>
            <div className="strong">
              <dt>You pay</dt>
              <dd data-testid="you-pay">{quote.display.total}</dd>
            </div>
            <div>
              <dt>Arrives</dt>
              <dd>In seconds</dd>
            </div>
          </dl>
          <p className="small">{SEND.networkNote}</p>
          {error ? (
            <p role="alert" className="app-warn app-note">
              {error}
            </p>
          ) : null}
          <div className="su-foot">
            <Button block disabled={busy} onClick={() => void toCode()}>
              {sendLabel}
            </Button>
          </div>
        </div>
      </Screen>
    );
  }

  if (step === "amount" && person) {
    const typed = micros !== undefined ? usdText(micros) : "$0";
    return (
      <Screen className="app-col">
        <TopBar back="/home" />
        <form className="app-viewin" key="amount" onSubmit={(e) => void toConfirm(e)} noValidate>
          <div className="flowhead">
            <h1>Send</h1>
            <button type="button" className="stl-btn stl-btn-quiet" onClick={() => setStep("pick")}>
              Back
            </button>
          </div>
          {locked ? (
            <div className="banner" role="status" data-testid="locked-banner">
              <span className="bd" />
              <b>Your money is safe.</b>
              <p>Cash-outs and sends unlock at {locked}.</p>
            </div>
          ) : null}
          <p className="recip sendto">
            <Mark seed={person.username} size={44} framed />
            <span>
              To <b>{person.displayName}</b>, @{person.username}
            </span>
          </p>
          <p className="co-entry" aria-live="polite" data-testid="entry">
            You send {typed}
          </p>
          <Field
            label="Amount"
            name="amount"
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.00"
            autoFocus
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
              setError(undefined);
            }}
            hint="In dollars."
            {...(error ? { error } : {})}
          />
          <Field
            label="What's it for?"
            name="note"
            autoComplete="off"
            placeholder="What's it for?"
            maxLength={NOTE_MAX}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          {options ? (
            <p className="small" data-testid="limit-line">
              Left to cash out or send today: {usdText(options.usedTodayUsd)} used of {usdText(options.dailyUsd)}
            </p>
          ) : null}
          <div className="su-foot">
            <Button type="submit" block disabled={busy || locked !== undefined}>
              Continue
            </Button>
          </div>
        </form>
      </Screen>
    );
  }

  return (
    <Screen className="app-col">
      <TopBar back="/home" />
      <form
        className="app-viewin"
        key="pick"
        onSubmit={(e) => {
          e.preventDefault();
          void lookup(query).then((p) => p && choose(p));
        }}
        noValidate
      >
        <div className="flowhead">
          <h1>Send</h1>
          <Link href="/home" className="stl-btn stl-btn-quiet">
            Cancel
          </Link>
        </div>
        <label className={`uname${missing ? " err" : ""}`}>
          <span aria-hidden="true">@</span>
          <input
            name="username"
            placeholder="username"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            autoFocus
            aria-label="Username"
            aria-describedby="uname-help"
            aria-invalid={missing ? true : undefined}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <p className={`help${missing ? " err" : ""}`} id="uname-help" aria-live="polite">
          {missing ? (
            missing
          ) : found ? (
            <>
              <b>{found.displayName}</b>, verified.{" "}
              <button type="button" className="stl-btn stl-btn-quiet" onClick={() => choose(found)}>
                Send to {firstName(found.displayName)}
              </button>
            </>
          ) : (
            (help ?? "")
          )}
        </p>
        {recent && recent.length > 0 && !found && !missing ? (
          <>
            <p className="small">Recent</p>
            <div className="people">
              {recent.map((r) => (
                <button key={r.username} type="button" className="person" onClick={() => void chooseRecent(r)}>
                  <Mark seed={r.username} size={40} framed />
                  <span className="who">
                    <b>{r.displayName}</b>
                    <span>@{r.username}</span>
                  </span>
                  <span className="micro">{whenRecent(r.lastSentAt)}</span>
                </button>
              ))}
            </div>
          </>
        ) : null}
        <p className="small">{SEND.pickSmall}</p>
      </form>
    </Screen>
  );
}

export default function Send() {
  return (
    <Suspense fallback={null}>
      <SendFlow />
    </Suspense>
  );
}
