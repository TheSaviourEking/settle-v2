"use client";

import { Button, Field, Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { TopBar } from "../../../components/TopBar";
import { api, ApiError, LOCAL_COPY, postJson } from "../../../lib/api";
import { feeLabel, holdClock, holdExpired, ngnText, rateText, unlockTime, usdText, type CashoutOptions, type CashoutQuote } from "../../../lib/cashout";
import { centsToMicros } from "../../../lib/money";

type Step = "amount" | "review" | "code";

const CHANGED = "The rate changed. Here's the new one.";
const TICK_MS = 250;

const fallback = (e: unknown): string => (e instanceof ApiError ? e.message : "Something went wrong. Try again.");

export default function CashOut() {
  const router = useRouter();
  const [options, setOptions] = useState<CashoutOptions>();
  const [loadError, setLoadError] = useState<string>();
  const [step, setStep] = useState<Step>("amount");
  const [bankId, setBankId] = useState<string>();
  const [amount, setAmount] = useState("");
  const [quote, setQuote] = useState<CashoutQuote>();
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const requoting = useRef(false);
  const confirming = useRef(false); // a confirm POST is in flight: no re-quote meanwhile, and no second submit

  const loadOptions = useCallback(() => {
    setLoadError(undefined);
    api<CashoutOptions>("/cashout/options")
      .then((o) => {
        setOptions(o);
        setBankId((id) => id ?? o.bankAccounts[0]?.id);
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
        else setLoadError(fallback(e));
      });
  }, [router]);
  useEffect(loadOptions, [loadOptions]);

  const bank = options?.bankAccounts.find((b) => b.id === bankId);
  const bankLabel = bank ? `${bank.bankName} ···${bank.last4}` : "";
  const micros = centsToMicros(amount);

  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
      else setError(fallback(e));
    },
    [router],
  );

  /** A quote for `micros`; null if it was refused (the reason is on screen). */
  const getQuote = useCallback(
    async (m: string, id: string): Promise<CashoutQuote | null> => {
      try {
        return await postJson<CashoutQuote>("/cashout/quotes", { amountUsd: m, bankAccountId: id });
      } catch (e) {
        fail(e);
        return null;
      }
    },
    [fail],
  );

  async function review(e: FormEvent) {
    e.preventDefault();
    if (busy || !options || !bankId) return;
    setError(undefined);
    setNotice(undefined);
    if (micros === undefined || BigInt(micros) === 0n) return setError("Enter the amount like 50 or 50.25.");
    if (BigInt(micros) < BigInt(options.minUsd)) return setError(`The smallest cash out is ${usdText(options.minUsd)}.`);
    if (BigInt(micros) > BigInt(options.remainingUsd)) {
      const limit = LOCAL_COPY["LIMIT_EXCEEDED"];
      return setError(typeof limit === "function" ? (limit({ remainingUsd: options.remainingUsd }) ?? "") : "");
    }
    setBusy(true);
    const q = await getQuote(micros, bankId);
    setBusy(false);
    if (q) {
      setQuote(q);
      setStep("review");
    }
  }

  // The hold runs on a clock while a quote is on screen.
  useEffect(() => {
    if (!quote) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(t);
  }, [quote]);

  /** At zero (or when the server says it expired) the rate is asked for again: an expired quote is never submitted. */
  const requote = useCallback(async () => {
    if (requoting.current || confirming.current || !quote || !bankId) return;
    requoting.current = true;
    setBusy(true);
    setError(undefined);
    const q = await getQuote(quote.amountUsd, bankId);
    requoting.current = false;
    setBusy(false);
    if (q) {
      setQuote(q);
      setCode("");
      setStep("review"); // a code is bound to its quote, so a new quote asks for a new one
      setNotice(CHANGED);
    } else {
      // Refused (paused, over the limit now, ...): back to the amount with the reason, never a loop on a dead quote.
      setQuote(undefined);
      setStep("amount");
    }
  }, [quote, bankId, getQuote]);

  useEffect(() => {
    if (step !== "amount" && quote && holdExpired(quote.expiresAt, now)) void requote();
  }, [step, quote, now, requote]);

  async function toCode() {
    if (busy || !quote || holdExpired(quote.expiresAt, Date.now())) return;
    setBusy(true);
    setError(undefined);
    try {
      await postJson("/step-up/code", { purpose: "cash_out", subjectId: quote.id });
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
      await postJson("/step-up/code", { purpose: "cash_out", subjectId: quote.id });
      setNotice("Sent again.");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }

  async function confirm(e: FormEvent) {
    e.preventDefault();
    if (confirming.current || requoting.current || busy || !quote) return;
    if (holdExpired(quote.expiresAt, Date.now())) return void requote();
    if (code.length !== 6) return setError("Enter the 6 digits we sent you.");
    confirming.current = true;
    setBusy(true);
    setError(undefined);
    let expired = false;
    try {
      const p = await postJson<{ serial: string }>("/cashouts", { quoteId: quote.id, code });
      router.replace(`/activity/${p.serial}`);
      return; // stays "in flight" while the page changes: a second tap does nothing
    } catch (err) {
      if (err instanceof ApiError && err.code === "QUOTE_EXPIRED") expired = true;
      else fail(err); // the code stays in the field
    }
    confirming.current = false;
    setBusy(false);
    if (expired) void requote();
  }

  const locked = options?.moneyOutLockedUntil ? unlockTime(options.moneyOutLockedUntil) : undefined;

  if (loadError) {
    return (
      <Screen className="app-col">
        <TopBar back="/home" />
        <div className="home-err">
          <p role="alert" className="app-warn">
            {loadError}
          </p>
          <div className="btns">
            <button type="button" className="stl-btn stl-btn-line" onClick={loadOptions}>
              Try again
            </button>
          </div>
        </div>
      </Screen>
    );
  }
  if (!options) {
    return (
      <Screen className="app-col">
        <TopBar back="/home" />
        <p aria-live="polite" className="home-err">
          Loading
        </p>
      </Screen>
    );
  }
  if (!bank) {
    return (
      <Screen className="app-col">
        <TopBar back="/home" />
        <p className="home-err">There's no bank account to cash out to yet.</p>
      </Screen>
    );
  }

  if (step === "review" && quote) {
    return (
      <Screen className="app-col">
        <TopBar />
        <div className="app-viewin" key="review">
          <div className="flowhead">
            <h1>Review</h1>
            <button type="button" className="stl-btn stl-btn-quiet" onClick={() => setStep("amount")}>
              Edit
            </button>
          </div>
          <p className="co-lbl">
            You cash out <b>{usdText(quote.amountUsd)}</b>. {quote.bank.name} ···{quote.bank.last4} gets
          </p>
          <p className="co-big" data-testid="ngn-net">
            {ngnText(quote.ngnNet)}
          </p>
          <dl className="kv">
            <div>
              <dt>Rate</dt>
              <dd>$1 = ₦{rateText(quote.effectiveRate)}</dd>
            </div>
            <div>
              <dt>That's</dt>
              <dd>{ngnText(quote.ngnGross)}</dd>
            </div>
            <div>
              <dt>{feeLabel(quote.feeBps)}</dt>
              <dd>−{ngnText(quote.feeNgn)}</dd>
            </div>
            <div className="strong">
              <dt>
                {quote.bank.name} ···{quote.bank.last4} gets
              </dt>
              <dd>{ngnText(quote.ngnNet)}</dd>
            </div>
            <div>
              <dt>Arrives</dt>
              <dd>Usually under a minute</dd>
            </div>
          </dl>
          <div className="holdline">
            <span>This rate is held for you</span>
            <span data-testid="hold">{holdClock(quote.expiresAt, now)}</span>
          </div>
          {notice ? (
            <p className="co-note" role="status">
              {notice}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="app-warn app-note">
              {error}
            </p>
          ) : null}
          <div className="su-foot">
            <Button block disabled={busy || options.paused || holdExpired(quote.expiresAt, now)} onClick={() => void toCode()}>
              Confirm cash out
            </Button>
          </div>
        </div>
      </Screen>
    );
  }

  if (step === "code" && quote) {
    return (
      <Screen className="app-col">
        <TopBar />
        <form className="app-viewin" key="code" onSubmit={(e) => void confirm(e)} noValidate>
          <div className="flowhead">
            <h1>Confirm it's you</h1>
            <button type="button" className="stl-btn stl-btn-quiet" onClick={() => setStep("review")}>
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
          <div className="holdline">
            <span>This rate is held for you</span>
            <span>{holdClock(quote.expiresAt, now)}</span>
          </div>
          <div className="su-foot">
            <Button type="submit" block disabled={busy}>
              Confirm cash out
            </Button>
            <Button variant="quiet" disabled={busy} onClick={() => void resend()}>
              Send a new code
            </Button>
          </div>
        </form>
      </Screen>
    );
  }

  const typed = micros !== undefined ? usdText(micros) : "$0";
  return (
    <Screen className="app-col">
      <TopBar back="/home" />
      <form className="app-viewin" key="amount" onSubmit={(e) => void review(e)} noValidate>
        <div className="flowhead">
          <h1>Cash out</h1>
          <Link href="/home" className="stl-btn stl-btn-quiet">
            Cancel
          </Link>
        </div>
        {options.paused ? (
          <div className="banner" role="status" data-testid="paused-banner">
            <span className="bd wait" />
            <b>Cash outs are delayed. Your dollars are safe.</b>
            <p>Getting paid works as normal.</p>
          </div>
        ) : null}
        {locked ? (
          <div className="banner" role="status" data-testid="locked-banner">
            <span className="bd" />
            <b>Your money is safe.</b>
            <p>Cash-outs and sends unlock at {locked}.</p>
          </div>
        ) : null}
        <p className="recip">
          To <b>{bankLabel}</b>, {bank.accountName}
        </p>
        {options.bankAccounts.length > 1 ? (
          <div className="app-exp" role="group" aria-label="Bank account">
            {options.bankAccounts.map((b) => (
              <button key={b.id} type="button" aria-pressed={b.id === bankId} className="stl-seg-btn" onClick={() => setBankId(b.id)}>
                {b.bankName} ···{b.last4}
              </button>
            ))}
          </div>
        ) : null}
        <p className="co-entry" aria-live="polite" data-testid="entry">
          You cash out {typed}
        </p>
        <p className="co-lbl">{bankLabel} gets the naira at a rate held for you on the next screen.</p>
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
        <p className="small" data-testid="limit-line">
          Left to cash out or send today: {usdText(options.usedTodayUsd)} used of {usdText(options.dailyUsd)}
        </p>
        <div className="su-foot">
          <Button type="submit" block disabled={busy || options.paused || locked !== undefined}>
            Review
          </Button>
        </div>
      </form>
    </Screen>
  );
}
