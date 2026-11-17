"use client";

import { Amount, amountText, Field, Mark } from "@settle/ui";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError, postJson } from "../lib/api";
import { centsToMicros, sendLine, sendPlain, toUsd } from "../lib/money";
import { payerError } from "../lib/pay";
import { CopyButton } from "./CopyButton";
import { QrCode } from "./QrCode";

/** Polled every 5 s: the public routes share one 60-a-minute allowance per address. */
export const INTENT_POLL_MS = 5_000;
const NAME_MAX = 60;
const MIN_MICROS = 1_000_000n;

interface Intent {
  intentId: string;
  addresses: { chain: string; address: string }[];
  expiresAt: string;
}

type Stage =
  | { kind: "form" }
  | { kind: "pay"; intent: Intent; address: string; micros: string; payer: string }
  | { kind: "received"; serial: string; micros: string };

/** "400.00" from a micro-unit string, for the box the payer types in. */
const plain = sendPlain;

/** The payer's whole page below the profile: the form, how to pay, the wait, and "Received". */
export function PayForm({
  username,
  slug,
  firstName,
  fixedAmount,
  prefill,
}: {
  username: string;
  slug?: string;
  firstName: string;
  fixedAmount: string | null;
  prefill?: { amount?: string; note?: string };
}) {
  const [stage, setStage] = useState<Stage>({ kind: "form" });
  const [name, setName] = useState("");
  const [amount, setAmount] = useState(fixedAmount ? plain(fixedAmount) : prefill?.amount ? plain(prefill.amount) : "");
  const [note, setNote] = useState(prefill?.note ?? "");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  // A fixed link submits the link's own amount; the box is only a display of it.
  const micros = fixedAmount ?? centsToMicros(amount);
  const valid = name.trim().length >= 1 && name.trim().length <= NAME_MAX && micros !== undefined && BigInt(micros) >= MIN_MICROS;

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (busy) return;
    if (name.trim() === "") return setError("Enter your name, so " + firstName + " knows who paid.");
    if (micros === undefined || BigInt(micros) < MIN_MICROS) return setError("Enter an amount of $1 or more, in dollars and cents.");
    setError(undefined);
    setBusy(true);
    try {
      const intent = await postJson<Intent>(`/public/${encodeURIComponent(username)}/intents`, {
        payerName: name.trim(),
        amount: micros,
        ...(slug ? { slug } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      const address = intent.addresses.find((a) => a.chain === "base")?.address;
      if (!address) {
        setError(`${firstName} can't take this kind of payment yet. Nothing has been sent.`);
        return;
      }
      setStage({ kind: "pay", intent, address, micros, payer: name.trim() });
    } catch (e) {
      setError(payerError(e instanceof ApiError ? e.code : "UNKNOWN", e instanceof ApiError ? e.message : ""));
    } finally {
      setBusy(false);
    }
  }

  if (stage.kind === "received") return <Received serial={stage.serial} micros={stage.micros} firstName={firstName} />;

  if (stage.kind === "pay") {
    return (
      <HowToPay
        intent={stage.intent}
        address={stage.address}
        micros={stage.micros}
        firstName={firstName}
        onReceived={(serial) => setStage({ kind: "received", serial, micros: stage.micros })}
        onRestart={() => setStage({ kind: "form" })}
      />
    );
  }

  return (
    <form className="pay-form" onSubmit={(e) => void submit(e)} noValidate>
      <Field label="Your name" name="payerName" autoComplete="name" maxLength={NAME_MAX} value={name} onChange={(e) => setName(e.target.value)} hint="Shown on the receipt exactly as you type it." />
      <Field
        label="Amount"
        name="amount"
        inputMode="decimal"
        autoComplete="off"
        placeholder="0.00"
        value={amount}
        onChange={(e) => setAmount(e.target.value)}
        readOnly={fixedAmount !== null}
        hint={fixedAmount !== null ? "Set by the link, in US dollars." : "In US dollars."}
      />
      <Field label="Note (optional)" name="note" maxLength={80} value={note} onChange={(e) => setNote(e.target.value)} />
      {error ? (
        <p role="alert" className="app-warn pay-err">
          {error}
        </p>
      ) : null}
      <button type="submit" className="stl-btn stl-btn-primary stl-btn-block" disabled={busy}>
        {valid && micros !== undefined ? `Pay ${amountText(toUsd(micros))}` : "Pay"}
      </button>
    </form>
  );
}

function HowToPay({
  intent,
  address,
  micros,
  firstName,
  onReceived,
  onRestart,
}: {
  intent: Intent;
  address: string;
  micros: string;
  firstName: string;
  onReceived: (serial: string) => void;
  onRestart: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [expired, setExpired] = useState(() => new Date(intent.expiresAt).getTime() <= Date.now());
  const done = useRef(false);
  const received = useRef(onReceived);
  received.current = onReceived;

  const check = useCallback(async (): Promise<void> => {
    if (done.current || document.visibilityState !== "visible") return;
    try {
      const s = await api<{ status: "waiting" | "received"; receiptSerial?: string }>(`/public/intents/${encodeURIComponent(intent.intentId)}`);
      if (s.status === "received" && s.receiptSerial && !done.current) {
        done.current = true;
        received.current(s.receiptSerial);
      }
    } catch {
      /* a missed check is fine: the next one asks again */
    }
  }, [intent.intentId]);

  useEffect(() => {
    const timer = setInterval(() => void check(), INTENT_POLL_MS);
    const onVisible = (): void => void check();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [check]);

  useEffect(() => {
    const left = new Date(intent.expiresAt).getTime() - Date.now();
    if (left <= 0) return;
    const t = setTimeout(() => setExpired(true), Math.min(left, 2 ** 31 - 1));
    return () => clearTimeout(t);
  }, [intent.expiresAt]);

  const send = sendLine(micros);

  return (
    <section className="pay-how" aria-label="How to pay">
      <p className="pay-sum">
        You're paying {firstName} <b>{amountText(toUsd(micros))}</b>
      </p>
      <p className="small" role="status">
        Waiting for your payment. This page updates by itself when it arrives.
      </p>

      <div className={open ? "disc open" : "disc"}>
        <button type="button" aria-expanded={open} aria-controls="pay-crypto" onClick={() => setOpen((o) => !o)}>
          <span>Paying from a crypto wallet?</span>
          <span className="pm" aria-hidden="true" />
        </button>
        {open ? (
          <div id="pay-crypto" className="disc-body">
            <div>
            <dl className="kv">
              <div>
                <dt>Network</dt>
                <dd>Base</dd>
              </div>
              <div>
                <dt>Asset</dt>
                <dd>USDC</dd>
              </div>
              <div>
                <dt>Send exactly</dt>
                <dd data-testid="pay-amount">{send}</dd>
              </div>
            </dl>
            <div className="pay-qr" data-testid="pay-qr">
              <QrCode text={address} label={`QR code for ${firstName}'s address`} />
            </div>
            <p className="small">To this address</p>
            <p className="pay-addr" data-testid="pay-address">
              {address}
            </p>
            <div className="btns">
              <CopyButton text={address} label="Copy address" noun="Address" />
              <CopyButton text={sendPlain(micros)} label="Copy amount" noun="Amount" />
            </div>
            <p className="small pay-net">
              Send on Base only. A payment sent on any other network can't be credited, so please check your wallet's network before you confirm.
            </p>
            </div>
          </div>
        ) : null}
      </div>

      {expired ? (
        <div className="pay-expired">
          <p role="status">This payment window has closed.</p>
          <p className="small">If you've already sent it, nothing is lost: it can only arrive at {firstName}'s address. If you haven't, you can start again.</p>
          <div className="btns">
            <button type="button" className="stl-btn stl-btn-line" onClick={onRestart}>
              Start again
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function Received({ serial, micros, firstName }: { serial: string; micros: string; firstName: string }) {
  return (
    <section className="pay-received app-viewin" data-testid="received" aria-label="Payment received">
      <h2 className="pay-rh">Received</h2>
      <div className="pay-ramt" aria-live="polite">
        <Amount value={toUsd(micros)} size="hero" />
      </div>
      <p className="pay-thanks">Thank you. {firstName} has your payment.</p>
      <div className="pay-seal">
        <span role="img" aria-label={`Payment mark for ${serial}`}>
          <Mark seed={serial} size={96} />
        </span>
        <p className="pay-serial">{serial}</p>
      </div>
      <div className="btns">
        <Link href={`/r/${serial}`} className="stl-btn stl-btn-primary">
          View receipt
        </Link>
      </div>
    </section>
  );
}
