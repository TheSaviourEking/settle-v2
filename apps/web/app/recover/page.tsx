"use client";

import { Button, Field, Screen } from "@settle/ui";
import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { IdCapture } from "../../components/IdCapture";
import { SupportLink, WithSupport } from "../../components/Support";
import { TopBar } from "../../components/TopBar";
import { api, postJson } from "../../lib/api";
import { unlockTime } from "../../lib/cashout";
import { ID_NAMES, PHONE_RULES, type IdKind } from "../../lib/copy";
import { canSend, photoParts, type Photos, type Shot } from "../../lib/photos";
import {
  contactBody,
  deadLede,
  fromText,
  heldLine,
  heldOf,
  idHelp,
  idLengthError,
  leftText,
  maskTyped,
  photoOffered,
  RECOVERY_COPY,
  refusalOf,
  triesLeft,
  triesLine,
  viewOf,
  waitingKind,
  type At,
  type ContactMode,
  type RecoveryStep,
  type Route,
  type View,
  type WaitingKind,
} from "../../lib/recovery";
import { firstName } from "../../lib/send";
import { SiteLink } from "../../components/Origins";

/**
 * Every recovery answer: `{}` at the bank form, else `{ step }`. Start and the reload read add `photo`, whether the
 * photo-of-ID route is offered. Never a name or a contact (C18).
 */
type Answer = { step?: RecoveryStep; photo?: boolean };
/** The new contact as typed on this page: the only place the page can show it from. */
type Typed = { mode: ContactMode; value: string };
/** Words a step keeps on its own screen: on the field, or under the form. */
type Local = { on: "field" | "form"; text: string; resend?: true };
/** A step's answer: on to `step`, or stay with `local`. Null when the page has already gone elsewhere. */
type Ran = { step: RecoveryStep | undefined } | { local: Local } | null;
type Run = (at: At, call: () => Promise<Answer>) => Promise<Ran>;
/** Words carried to the next screen (CONFLICT, said calmly; CONTACT_IN_USE, on the field). */
type Arrival = { text: string; calm: boolean; field: boolean };

interface Bank {
  code: string;
  name: string;
}

interface Me {
  displayName: string;
  frozen: boolean;
  locked: boolean;
  moneyOutLockedUntil: string | null;
}

const ID_KINDS: readonly IdKind[] = ["nin", "bvn"];
const DAY_MS = 86_400_000;

/**
 * Account recovery, for someone who lost the email or phone on their account. One flow, driven by the API's
 * `{ step }`: start, the bank account, the NIN or BVN (or a photo of the ID), the new contact and its code, then
 * the held screen (`done`) or the waiting one (`awaiting_review`). A reload asks `GET /v1/recovery` where the attempt
 * stands. Every call goes through `api()` under `/api/v1`, so the recovery cookie (path `/api/v1/recovery`) comes
 * back with it. The page never shows a name or contact it wasn't typed, and counts tries left only for refusals it
 * has seen since the attempt's start.
 */
export default function Recover() {
  const [view, setView] = useState<View>();
  // Bumped on every move, so a screen always starts fresh, even when it is the one already shown.
  const [visit, setVisit] = useState(0);
  const [arrival, setArrival] = useState<Arrival | null>(null);
  const [start, setStart] = useState<{ text: string; off: boolean } | null>(null);
  const [route, setRoute] = useState<Route | null>(null);
  const [typed, setTyped] = useState<Typed | null>(null);
  const [starting, setStarting] = useState(false);
  // The photo route, as start and the reload read answer it: hidden until the API says it is offered.
  const [photo, setPhoto] = useState(false);
  // Tries left are known only for an attempt this page has seen since its start: a reload knows neither.
  const seen = useRef(0);
  const known = useRef(false);
  const routeRef = useRef<Route | null>(null);

  const go = useCallback((next: View, carry: Arrival | null = null) => {
    setArrival(carry);
    setView(next);
    setVisit((n) => n + 1);
  }, []);
  const took = (r: Route) => {
    routeRef.current = r;
    setRoute(r);
  };

  // On load and on every reload: where the attempt stands. No live attempt (no cookie yet) is the start.
  useEffect(() => {
    api<Answer>("/recovery")
      .then((r) => {
        setPhoto(photoOffered(r));
        go(viewOf(r.step, null));
      })
      .catch((e: unknown) => {
        const r = refusalOf("start", e);
        if (r.kind === "start" && r.off) setStart({ text: r.text, off: true });
        else if (r.kind === "here") setStart({ text: r.text, off: false });
        go("start");
      });
  }, [go]);

  /** Start, and Start again: always a new attempt, at the bank form. */
  async function begin() {
    if (starting) return;
    setStarting(true);
    try {
      const r = await api<Answer>("/recovery/start", { method: "POST" });
      setPhoto(photoOffered(r));
      seen.current = 0;
      known.current = true;
      routeRef.current = null;
      setRoute(null);
      setTyped(null);
      setStart(null);
      go("bank");
    } catch (e) {
      const r = refusalOf("start", e);
      setStart({ text: r.kind === "start" || r.kind === "here" ? r.text : RECOVERY_COPY.noAnswer, off: r.kind === "start" && r.off });
      go("start");
    } finally {
      setStarting(false);
    }
  }

  /** One step's call. Refusals that move the flow (dead, ended, CONFLICT, contact in use) move it here. */
  const run: Run = useCallback(
    async (at, call) => {
      try {
        const r = await call();
        return { step: r.step };
      } catch (e) {
        const r = refusalOf(at, e);
        if (r.kind === "here") return { local: r };
        if (r.kind === "noMatch") {
          seen.current += 1;
          return { local: { on: "field", text: triesLine(r.text, triesLeft(seen.current, known.current)) } };
        }
        if (r.kind === "dead") go("dead");
        else if (r.kind === "start") {
          setStart({ text: r.text, off: r.off });
          go("start");
        } else if (r.kind === "resume") go(viewOf(r.step, routeRef.current), { text: r.text, calm: true, field: false });
        else if (r.kind === "noPhoto") {
          setPhoto(false);
          go("id", { text: r.text, calm: false, field: false });
        } else go("contact", { text: r.text, calm: false, field: true });
        return null;
      }
    },
    [go],
  );

  /** On to the screen for `step`, by the route this page took. */
  const onStep = (step: RecoveryStep | undefined, r?: Route) => {
    if (r) took(r);
    go(viewOf(step, routeRef.current));
  };

  if (!view) {
    return (
      <Shell>
        <p aria-live="polite" className="home-err">
          Loading
        </p>
      </Shell>
    );
  }

  const key = `${view}-${visit}`;
  switch (view) {
    case "start":
      return (
        <Shell back="/signin">
          <div className="su app-viewin" key={key}>
            <div className="su-gap" />
            <h1 className="title">Can&apos;t get your code?</h1>
            <p className="lede">If you&apos;ve lost the phone or email on your account, you can show it&apos;s you another way. It takes about five minutes.</p>
            <ol className="del-list">
              <li>
                <b>Your bank account.</b> One that&apos;s on your Settle account. We check it with the bank.
              </li>
              <li>
                <b>
                  Your {ID_NAMES.nin} or {ID_NAMES.bvn}.
                </b>
                {photo ? " Or a photo of your ID and a selfie, checked by a person." : null}
              </li>
              <li>
                <b>A new phone or email.</b> Your codes go there from now on.
              </li>
              <li>
                <b>Then a 24-hour hold.</b> You can be paid straight away. Cash-outs and sends wait a day, so if this isn&apos;t you, there&apos;s time to
                stop it.
              </li>
            </ol>
            {start ? (
              <p className="fmsg rc-msg" role="alert">
                <WithSupport text={start.text} />
              </p>
            ) : null}
            <div className="su-foot">
              <Button block disabled={starting || start?.off === true} onClick={() => void begin()}>
                Start
              </Button>
              <Link href="/signin" className="stl-btn stl-btn-quiet">
                I have my code after all
              </Link>
            </div>
          </div>
        </Shell>
      );
    case "bank":
      return (
        <Shell>
          <BankStep key={key} arrival={arrival} run={run} onBack={() => go("start")} onStep={(s) => onStep(s)} />
        </Shell>
      );
    case "id":
      return (
        <Shell>
          <IdStep key={key} arrival={arrival} run={run} onRestart={() => void begin()} {...(photo ? { onPhoto: () => go("photo") } : {})} onStep={(s) => onStep(s, "id")} />
        </Shell>
      );
    case "photo":
      return (
        <Shell>
          <PhotoStep key={key} arrival={arrival} run={run} onBack={() => go("id")} onRestart={() => void begin()} onSent={() => took("photo")} onStep={(s) => onStep(s, "photo")} />
        </Shell>
      );
    case "contact":
      return (
        <Shell>
          <ContactStep
            key={key}
            arrival={arrival}
            run={run}
            onRestart={() => void begin()}
            onStep={(t, s) => {
              setTyped(t);
              onStep(s);
            }}
          />
        </Shell>
      );
    case "code":
      return (
        <Shell>
          <CodeStep key={key} arrival={arrival} typed={typed} run={run} onRestart={() => void begin()} onChange={() => go("contact")} onStep={(s) => onStep(s)} />
        </Shell>
      );
    case "done":
      return (
        <Shell>
          <Done key={key} typed={typed} />
        </Shell>
      );
    case "waiting":
      return (
        <Shell>
          <Waiting key={key} kind={typed ? waitingKind(route) : "reload"} typed={typed} />
        </Shell>
      );
    case "dead":
      return (
        <Shell>
          <div className="su app-viewin" key={key}>
            <div className="su-gap" />
            <h1 className="title">{RECOVERY_COPY.deadTitle}</h1>
            <p className="lede">{deadLede(photo)}</p>
            <div className="su-foot">
              <Button block disabled={starting} onClick={() => void begin()}>
                Start again
              </Button>
            </div>
          </div>
        </Shell>
      );
  }
}

function Shell({ back, children }: { back?: string; children: ReactNode }) {
  return (
    <Screen className="app-col">
      <TopBar {...(back ? { back } : {})} />
      {children}
    </Screen>
  );
}

/** Back, or Start again on every step after the bank form, and how far along this is. */
function StepTop({ n, back, onBack }: { n: 1 | 2 | 3; back: "Back" | "Start again"; onBack: () => void }) {
  return (
    <>
      <div className="rc-top">
        <button type="button" className="stl-btn stl-btn-quiet" onClick={onBack}>
          {back}
        </button>
        <span className="small">{n} of 3</span>
      </div>
      <div className="su-prog" aria-hidden="true">
        <i style={{ width: `${(n * 100) / 3}%` }} />
      </div>
    </>
  );
}

/** Words carried here from the step before, said calmly (CONFLICT), or as a refusal. */
function Note({ text, calm }: { text: string; calm?: boolean }) {
  return (
    <p className={calm ? "fmsg calm" : "fmsg"} role={calm ? "status" : "alert"}>
      <WithSupport text={text} />
    </p>
  );
}

const formNote = (a: Arrival | null): Arrival | null => (a && !a.field ? a : null);

function BankStep({ arrival, run, onBack, onStep }: { arrival: Arrival | null; run: Run; onBack: () => void; onStep: (s: RecoveryStep | undefined) => void }) {
  const selectId = useId();
  const [banks, setBanks] = useState<Bank[]>([]);
  const [bankCode, setBankCode] = useState("");
  const [account, setAccount] = useState("");
  const [field, setField] = useState<string>();
  const [note, setNote] = useState<Arrival | null>(formNote(arrival));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ banks: Bank[] }>("/banks")
      .then((r) => setBanks(r.banks))
      .catch(() => setNote({ text: RECOVERY_COPY.banksFailed, calm: false, field: false }));
  }, []);

  const ready = bankCode !== "" && /^\d{10}$/.test(account);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setField(undefined);
    setNote(null);
    const r = await run("bank", () => postJson<Answer>("/recovery/bank", { bankCode, accountNumber: account }));
    if (r === null) return;
    setBusy(false);
    if ("local" in r) return r.local.on === "field" ? setField(r.local.text) : setNote({ text: r.local.text, calm: false, field: false });
    onStep(r.step);
  }

  return (
    <form className="su app-viewin" onSubmit={(e) => void submit(e)} noValidate>
      <StepTop n={1} back="Back" onBack={onBack} />
      <h1 className="title">Your bank account</h1>
      <p className="lede">Use a bank account that&apos;s on your Settle account. We check it with the bank, then ask for one more thing.</p>
      <div className="stl-field">
        <label className="stl-field-label" htmlFor={selectId}>
          Bank
        </label>
        <select
          id={selectId}
          className="app-select"
          value={bankCode}
          onChange={(e) => {
            setBankCode(e.target.value);
            setField(undefined);
          }}
        >
          <option value="">Choose your bank</option>
          {banks.map((b) => (
            <option key={b.code} value={b.code}>
              {b.name}
            </option>
          ))}
        </select>
      </div>
      <div style={{ height: 24 }} />
      <Field
        label="Account number"
        name="accountNumber"
        inputMode="numeric"
        autoComplete="off"
        maxLength={10}
        placeholder="10 digits"
        value={account}
        onChange={(e) => {
          setAccount(e.target.value.replace(/\D/g, ""));
          setField(undefined);
        }}
        {...(field ? { error: field } : { hint: "10 digits, as your bank shows it." })}
      />
      {note ? <Note text={note.text} calm={note.calm} /> : null}
      <div className="su-foot">
        <Button type="submit" block disabled={!ready || busy}>
          {busy ? "Checking" : "Continue"}
        </Button>
      </div>
    </form>
  );
}

function IdStep({
  arrival,
  run,
  onRestart,
  onPhoto,
  onStep,
}: {
  arrival: Arrival | null;
  run: Run;
  onRestart: () => void;
  /** Absent when the photo route is not offered: the option is not shown. */
  onPhoto?: () => void;
  onStep: (s: RecoveryStep | undefined) => void;
}) {
  const [kind, setKind] = useState<IdKind>("nin");
  const [number, setNumber] = useState("");
  const [error, setError] = useState<string | undefined>(arrival?.field ? arrival.text : undefined);
  const [note, setNote] = useState<Arrival | null>(formNote(arrival));
  const [busy, setBusy] = useState(false);

  async function check(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const tooShort = idLengthError(kind, number);
    if (tooShort) return setError(tooShort);
    setBusy(true);
    setError(undefined);
    setNote(null);
    const r = await run("id", () => postJson<Answer>("/recovery/identity", { kind, number }));
    if (r === null) return;
    setBusy(false);
    if ("local" in r) return setError(r.local.text);
    onStep(r.step);
  }

  return (
    <form className="su app-viewin" onSubmit={(e) => void check(e)} noValidate>
      <StepTop n={2} back="Start again" onBack={onRestart} />
      <h1 className="title">Confirm it&apos;s you</h1>
      <p className="lede">
        Enter your {ID_NAMES.nin} or {ID_NAMES.bvn}.
      </p>
      <div className="stl-seg rc-mode" role="group" aria-label="Use">
        {ID_KINDS.map((k) => (
          <button
            key={k}
            type="button"
            className="stl-seg-btn"
            aria-pressed={k === kind}
            onClick={() => {
              setKind(k);
              setError(undefined);
            }}
          >
            {ID_NAMES[k]}
          </button>
        ))}
      </div>
      <Field
        className="rc-id"
        label={ID_NAMES[kind]}
        name="idNumber"
        inputMode="numeric"
        autoComplete="off"
        maxLength={11}
        placeholder="11 digits"
        spellCheck={false}
        value={number}
        onChange={(e) => {
          setNumber(e.target.value.replace(/\D/g, "").slice(0, 11));
          setError(undefined);
        }}
        {...(error ? { error } : { hint: idHelp })}
      />
      {note ? <Note text={note.text} calm={note.calm} /> : null}
      <div className="su-foot">
        <Button type="submit" block disabled={busy}>
          {busy ? "Checking" : "Check"}
        </Button>
        {onPhoto ? (
          <Button variant="quiet" disabled={busy} onClick={onPhoto}>
            Use a photo of my ID instead
          </Button>
        ) : null}
      </div>
    </form>
  );
}

function PhotoStep({
  arrival,
  run,
  onBack,
  onRestart,
  onSent,
  onStep,
}: {
  arrival: Arrival | null;
  run: Run;
  onBack: () => void;
  onRestart: () => void;
  onSent: () => void;
  onStep: (s: RecoveryStep | undefined) => void;
}) {
  const [photos, setPhotos] = useState<Photos>({});
  const [preparing, setPreparing] = useState<Shot[]>([]);
  const [message, setMessage] = useState<string | undefined>(arrival?.text);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  async function send() {
    if (busy || !canSend(photos, preparing)) return;
    setBusy(true);
    setMessage(undefined);
    const form = new FormData();
    for (const p of photoParts(photos)) form.set(p.name, p.blob, p.filename);
    const r = await run("photo", () => api<Answer>("/recovery/document", { method: "POST", body: form }));
    if (r === null) return;
    setBusy(false);
    if ("local" in r) return setMessage(r.local.text);
    onSent();
    if (r.step === "contact") setSent(true);
    else onStep(r.step);
  }

  if (sent) {
    return (
      <div className="su app-viewin" key="sent">
        <StepTop n={2} back="Start again" onBack={onRestart} />
        <p className="small">
          <span className="chip pending">Checking</span>
        </p>
        <h1 className="title rc-sent">Sent for checking.</h1>
        <p className="lede">Next, a new email or phone for your codes. Your money is safe while we check.</p>
        <div className="su-foot">
          <Button block onClick={() => onStep("contact")}>
            Continue
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="su app-viewin" key="photos">
      <StepTop n={2} back="Back" onBack={onBack} />
      <h1 className="title">A photo of your ID</h1>
      <p className="lede">Then a selfie. A person at Settle checks them against your bank account. Most are done within a day.</p>
      <IdCapture photos={photos} onChange={setPhotos} onPreparing={setPreparing} {...(message ? { message } : {})} />
      <div className="su-foot">
        <Button block disabled={busy || !canSend(photos, preparing)} onClick={() => void send()}>
          {busy ? "Sending" : "Send for checking"}
        </Button>
      </div>
    </div>
  );
}

function ContactStep({ arrival, run, onRestart, onStep }: { arrival: Arrival | null; run: Run; onRestart: () => void; onStep: (t: Typed, s: RecoveryStep | undefined) => void }) {
  const [mode, setMode] = useState<ContactMode>("email");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | undefined>(arrival?.field ? arrival.text : undefined);
  const [note, setNote] = useState<Arrival | null>(formNote(arrival));
  const [busy, setBusy] = useState(false);
  const email = mode === "email";

  async function send(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const c = contactBody(mode, value);
    if (!c.ok) return setError(c.error);
    setBusy(true);
    setError(undefined);
    setNote(null);
    const r = await run("contact", () => postJson<Answer>("/recovery/contact", { contact: c.contact }));
    if (r === null) return;
    setBusy(false);
    if ("local" in r) return r.local.on === "field" ? setError(r.local.text) : setNote({ text: r.local.text, calm: false, field: false });
    onStep({ mode, value: value.trim() }, r.step);
  }

  return (
    <form className="su app-viewin" onSubmit={(e) => void send(e)} noValidate>
      <StepTop n={3} back="Start again" onBack={onRestart} />
      <h1 className="title">Your new email or phone</h1>
      <p className="lede">Your codes go here from now on. We&apos;ll send a code to check it&apos;s yours.</p>
      <div className="stl-seg rc-mode" role="group" aria-label="Replace">
        {(["email", "phone"] as const).map((m) => (
          <button
            key={m}
            type="button"
            className="stl-seg-btn"
            aria-pressed={m === mode}
            onClick={() => {
              setMode(m);
              setValue("");
              setError(undefined);
            }}
          >
            {m === "email" ? "Email" : "Phone"}
          </button>
        ))}
      </div>
      <Field
        key={mode}
        label={email ? "New email" : "New phone number"}
        name={email ? "email" : "phone"}
        type={email ? "email" : "tel"}
        inputMode={email ? "email" : "tel"}
        autoComplete={email ? "email" : "tel"}
        placeholder={email ? "you@example.com" : PHONE_RULES.example}
        spellCheck={false}
        autoCapitalize="off"
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
          setError(undefined);
        }}
        {...(error ? { error } : {})}
      />
      {note ? <Note text={note.text} calm={note.calm} /> : null}
      <div className="su-foot">
        <Button type="submit" block disabled={busy}>
          {busy ? "Sending" : "Send code"}
        </Button>
      </div>
    </form>
  );
}

function CodeStep({
  arrival,
  typed,
  run,
  onRestart,
  onChange,
  onStep,
}: {
  arrival: Arrival | null;
  typed: Typed | null;
  run: Run;
  onRestart: () => void;
  onChange: () => void;
  onStep: (s: RecoveryStep | undefined) => void;
}) {
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  // The code expired (or none is live): the new-code action sits with the message, as drawn.
  const [expired, setExpired] = useState(false);
  const [info, setInfo] = useState<string>();
  const [note, setNote] = useState<Arrival | null>(formNote(arrival));
  const [busy, setBusy] = useState(false);

  async function verify(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (code.length !== 6) return setError("Enter the 6 digits we sent you.");
    setBusy(true);
    setError(undefined);
    setExpired(false);
    setInfo(undefined);
    setNote(null);
    const r = await run("code", () => postJson<Answer>("/recovery/verify", { code }));
    if (r === null) return;
    setBusy(false);
    if ("local" in r) {
      setExpired(r.local.resend === true);
      return r.local.on === "field" ? setError(r.local.text) : setNote({ text: r.local.text, calm: false, field: false });
    }
    onStep(r.step);
  }

  /** The same contact again: a new code, and the old one stops working. */
  async function again() {
    const c = typed ? contactBody(typed.mode, typed.value) : null;
    if (busy || !c?.ok) return;
    setBusy(true);
    setError(undefined);
    setExpired(false);
    setInfo(undefined);
    setNote(null);
    const r = await run("code", () => postJson<Answer>("/recovery/contact", { contact: c.contact }));
    if (r === null) return;
    setBusy(false);
    if ("local" in r) return r.local.on === "field" ? setError(r.local.text) : setNote({ text: r.local.text, calm: false, field: false });
    setCode("");
    setInfo("Sent again.");
  }

  const title = typed ? (typed.mode === "email" ? "Check your email" : "Check your phone") : "Check your new email or phone";
  return (
    <form className="su app-viewin" onSubmit={(e) => void verify(e)} noValidate>
      <StepTop n={3} back="Start again" onBack={onRestart} />
      <h1 className="title">{title}</h1>
      <p className="lede">
        {typed ? (
          <>
            We sent a 6-digit code to <b>{typed.value}</b>.
          </>
        ) : (
          "We sent a 6-digit code to your new email or phone."
        )}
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
          setExpired(false);
        }}
        {...(error ? { error } : info ? { hint: info } : {})}
      />
      {expired && typed ? (
        <Button variant="quiet" className="rc-again" disabled={busy} onClick={() => void again()}>
          Send a new code
        </Button>
      ) : null}
      {note ? <Note text={note.text} calm={note.calm} /> : null}
      <div className="su-foot">
        <Button type="submit" block disabled={busy}>
          Continue
        </Button>
        {typed && !expired ? (
          <Button variant="quiet" disabled={busy} onClick={() => void again()}>
            Send a new code
          </Button>
        ) : null}
        <Button variant="quiet" disabled={busy} onClick={onChange}>
          Use a different email or phone
        </Button>
      </div>
    </form>
  );
}

function CheckMark() {
  return (
    <svg className="check" viewBox="0 0 44 44" aria-hidden="true">
      <circle cx="22" cy="22" r="21" />
      <path d="M14 22.5l5.5 5.5L30.5 16" />
    </svg>
  );
}

/**
 * `done`. With the session the verify set, the held screen, read from /me: it keys on `locked` and names the unlock
 * time only when /me has one. Without a session (the worker finished the recovery first), "sign in", with no times
 * and no contact.
 */
function Done({ typed }: { typed: Typed | null }) {
  const [me, setMe] = useState<Me | null>();
  useEffect(() => {
    api<Me>("/me")
      .then(setMe)
      .catch(() => setMe(null));
  }, []);

  if (me === undefined) {
    return (
      <p aria-live="polite" className="home-err">
        Loading
      </p>
    );
  }
  if (me === null) {
    return (
      <div className="su app-viewin">
        <div className="done-top">
          <CheckMark />
          <p className="lede">You&apos;re back in.</p>
        </div>
        <p className="rc-h">Sign in with your new email or phone.</p>
        <p className="lede rc-after">For your safety, money can&apos;t leave your account for a short while. We&apos;ve emailed you the details.</p>
        <div className="su-foot">
          <Link href="/signin" className="stl-btn stl-btn-primary stl-btn-block">
            Sign in
          </Link>
        </div>
      </div>
    );
  }
  return <Held me={me} typed={typed} />;
}

function Held({ me, typed }: { me: Me; typed: Typed | null }) {
  const held = heldOf(me);
  const line = heldLine(held);
  const at = held.kind === "timed" ? held.at : null;
  const [now, setNow] = useState(() => Date.now());
  const total = useRef(at ? Math.max(DAY_MS, new Date(at).getTime() - Date.now()) : DAY_MS);
  useEffect(() => {
    if (!at) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [at]);
  const left = at ? Math.max(0, new Date(at).getTime() - now) : 0;

  return (
    <div className="su app-viewin">
      <div className="done-top">
        <CheckMark />
        <p className="lede">You&apos;re back in, {firstName(me.displayName)}.</p>
      </div>
      {line ? (
        <p className="rc-h" data-testid="held-line">
          {line}
        </p>
      ) : null}
      {at ? (
        <>
          <div className="meter" aria-hidden="true">
            <i style={{ "--w": `${((left * 100) / total.current).toFixed(3)}%` } as CSSProperties} />
          </div>
          <div className="timer">
            <span>Unlocks {unlockTime(at)}</span>
            <span aria-live="off">{leftText(left)}</span>
          </div>
        </>
      ) : null}
      <dl className="kv rc-kv">
        <div>
          <dt>Getting paid</dt>
          <dd>Works now</dd>
        </div>
        <div>
          <dt>Your link</dt>
          <dd>Works now</dd>
        </div>
        {at ? (
          <div>
            <dt>Cash out and send</dt>
            <dd>From {fromText(at)}</dd>
          </div>
        ) : null}
        {typed ? (
          <div>
            <dt>Codes now go to</dt>
            <dd>{typed.value}</dd>
          </div>
        ) : null}
      </dl>
      <p className="small rc-after">When sign-in details change, money waits a day. If someone else did this, the real owner has time to stop it.</p>
      <h2 className="st-h rc-told">We told the email and phone that were on your account</h2>
      <p className="small">They got a message with a way to stop this if it wasn&apos;t you. If a phone was on your account before the change, it got a text with the same news.</p>
      <div className="su-foot">
        <Link href="/home" className="stl-btn stl-btn-primary stl-btn-block">
          Go to your dollars
        </Link>
      </div>
    </div>
  );
}

/**
 * `awaiting_review`. The photo route this page took: "We're checking your ID", one copy for every account. The ID
 * route: a person, no time. After a reload the route is unknown: no time, no reason, and "your new email or phone".
 * The contact shown is the one typed on this page, masked; it is never stored or fetched.
 */
function Waiting({ kind, typed }: { kind: WaitingKind; typed: Typed | null }) {
  const masked = typed ? maskTyped(typed.value) : null;
  return (
    <div className="su app-viewin">
      <div className="su-gap" />
      <p className="small">
        <span className="chip pending">Checking</span>
      </p>
      <h1 className="title rc-sent">{kind === "photo" ? "We're checking your ID." : "We're checking your account."}</h1>
      {kind === "photo" ? (
        <p className="lede">
          Most are done within a day. We&apos;ll message <b>{masked}</b> when you&apos;re back in. If you haven&apos;t heard from us by this time tomorrow, email <SupportLink />.
        </p>
      ) : kind === "person" ? (
        <p className="lede">
          A person at Settle needs to look at this before you&apos;re back in. If you need us, email <SupportLink />.
        </p>
      ) : (
        <p className="lede">
          We&apos;ll message your new email or phone when you&apos;re back in. If you haven&apos;t heard from us by this time tomorrow, email <SupportLink />.
        </p>
      )}
      <dl className="kv">
        <div>
          <dt>Your money</dt>
          <dd>Safe, where you left it</dd>
        </div>
        <div>
          <dt>Getting paid</dt>
          <dd>Works now</dd>
        </div>
        {masked && kind !== "reload" ? (
          <div>
            <dt>{kind === "photo" ? "Your codes will go to" : "We'll message"}</dt>
            <dd>{masked}</dd>
          </div>
        ) : null}
      </dl>
      <p className="small rc-after">
        {kind === "photo"
          ? "You can close this page. When you're back in, cash-outs and sends wait a day, as after any change to sign-in details."
          : kind === "person"
            ? "You can close this page. We'll message you when you're back in."
            : "You can close this page."}
      </p>
      <div className="su-foot">
        <SiteLink href="/" className="stl-btn stl-btn-line stl-btn-block">
          Close
        </SiteLink>
      </div>
    </div>
  );
}
