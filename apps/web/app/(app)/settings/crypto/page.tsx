"use client";

import { Amount, Button, Field, Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { StepUpCode } from "../../../../components/StepUpCode";
import { TopBar } from "../../../../components/TopBar";
import { VerifyPrompt } from "../../../../components/VerifyPrompt";
import { api, ApiError, postJson, requestStepUpCode } from "../../../../lib/api";
import { usdText } from "../../../../lib/cashout";
import { CRYPTO } from "../../../../lib/copy";
import { addedLine, cryptoErrorMessage, cryptoRefusal, maskAddress, readyLabel, type Refusal, type SavedAddress, type WithdrawQuote } from "../../../../lib/crypto";
import { moneyOutFailure } from "../../../../lib/send";
import { centsToMicros, toUsd } from "../../../../lib/money";
import { verifyPromptOf } from "../../../../lib/verify";

/**
 * Settings › Wallet addresses: the one place with crypto words, and only for someone who can withdraw.
 *
 * - list: saved addresses, each Ready or cooling off ("Ready from …")
 * - add: the address and a name, then the check, then a code, then "Added"
 * - amount, confirm, code: a withdrawal to a ready address; once confirmed, its status is the activity page
 */
type View = "list" | "add" | "amount" | "confirm" | "code";
type AddPhase = { at: "form" } | { at: "code"; pendingId: string } | { at: "done"; added: SavedAddress };

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const LABEL_MAX = 24;
const HELP = "Copy it from the wallet you'll receive in. It starts with 0x.";

const nameOf = (a: Pick<SavedAddress, "label">): string => a.label ?? "New address";

/** A refusal in the designed words, with what can be done next. */
function RefusalBox({ refusal, actions }: { refusal: Refusal; actions: { label: string; quiet?: boolean; onClick: () => void }[] }) {
  return (
    <div className="app-cfm" role="alert">
      <p className="app-cfm-name">{refusal.title}</p>
      <p className="small">{refusal.body}</p>
      <div className="app-cfm-actions">
        {actions.map((a) => (
          <button key={a.label} type="button" className={`stl-btn ${a.quiet ? "stl-btn-quiet" : "stl-btn-line"}`} onClick={a.onClick}>
            {a.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function AddressRow({ a, onSend }: { a: SavedAddress; onSend?: () => void }) {
  return (
    <div className="pf" data-testid="saved-address">
      <div className="bk-r">
        <b>{nameOf(a)}</b>
        <span className={`micro${a.coolingOff ? " chip-waiting" : ""}`}>{readyLabel(a)}</span>
        <span className="small addrm">{maskAddress(a.address)}</span>
      </div>
      {onSend && !a.coolingOff ? (
        <div className="bk-a">
          <button type="button" className="stl-btn stl-btn-quiet" onClick={onSend}>
            Send to it
          </button>
        </div>
      ) : null}
    </div>
  );
}

export default function CryptoSettings() {
  const router = useRouter();
  const [allowed, setAllowed] = useState(false);
  const [balance, setBalance] = useState<string>();
  const [addresses, setAddresses] = useState<SavedAddress[]>();
  const [view, setView] = useState<View>("list");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  // add
  const [phase, setPhase] = useState<AddPhase>({ at: "form" });
  const [address, setAddress] = useState("");
  const [label, setLabel] = useState("");
  const [fieldError, setFieldError] = useState<string>();
  const [addRefusal, setAddRefusal] = useState<{ code: string; refusal: Refusal }>();

  // withdraw
  const [chosen, setChosen] = useState<SavedAddress>();
  const [amount, setAmount] = useState("");
  const [quote, setQuote] = useState<WithdrawQuote>();
  const [sendRefusal, setSendRefusal] = useState<{ code: string; refusal: Refusal }>();
  const [prompt, setPrompt] = useState<{ text: string; href: string } | null>(null);
  const confirming = useRef(false);

  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
      else setError(e instanceof ApiError ? cryptoErrorMessage(e.code, e.detail, e.message) : "Something went wrong. Try again.");
    },
    [router],
  );
  /** A withdrawal's quote or code request failed: nothing is set aside before confirm, and the words say so. */
  const failBeforeSend = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
      else {
        // A limit refusal keeps the API's words; the verify line (D20) sits beside it when the API offers one.
        setError(moneyOutFailure(e, "before", cryptoErrorMessage));
        setPrompt(verifyPromptOf(e, "/settings/crypto"));
      }
    },
    [router],
  );

  const load = useCallback(async () => {
    try {
      const me = await api<{ canWithdraw: boolean; balance: string }>("/me");
      // Someone who can't withdraw never sees this screen (the list would refuse them anyway).
      if (!me.canWithdraw) return router.replace("/settings");
      const r = await api<{ addresses: SavedAddress[] }>("/withdraw-addresses");
      setAllowed(true);
      setBalance(me.balance);
      setAddresses(r.addresses);
    } catch (e) {
      fail(e);
    }
  }, [router, fail]);

  useEffect(() => {
    void load();
  }, [load]);

  const toList = () => {
    setView("list");
    setError(undefined);
    void load();
  };

  const startAdd = () => {
    setPhase({ at: "form" });
    setAddress("");
    setLabel("");
    setFieldError(undefined);
    setAddRefusal(undefined);
    setError(undefined);
    setView("add");
  };

  async function check(e?: FormEvent) {
    e?.preventDefault();
    if (busy) return;
    setFieldError(undefined);
    setAddRefusal(undefined);
    setError(undefined);
    const a = address.trim();
    if (!ADDRESS.test(a)) return setFieldError(a ? "That doesn't look like an address on Base. It starts with 0x and has 42 characters." : "Paste the address first.");
    setBusy(true);
    try {
      const r = await postJson<{ pendingId: string }>("/withdraw-addresses/check", { address: a, ...(label.trim() ? { label: label.trim() } : {}) });
      await requestStepUpCode("add_withdraw_address", r.pendingId);
      setPhase({ at: "code", pendingId: r.pendingId });
    } catch (err) {
      const refusal = err instanceof ApiError ? cryptoRefusal(err.code, "add") : undefined;
      if (refusal && err instanceof ApiError) setAddRefusal({ code: err.code, refusal });
      else fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function add(pendingId: string, code: string): Promise<string | undefined> {
    try {
      const added = await postJson<SavedAddress>("/withdraw-addresses", { pendingId, code });
      setPhase({ at: "done", added });
      return undefined;
    } catch (err) {
      if (err instanceof ApiError && err.code === "UNAUTHENTICATED") {
        router.replace("/signin");
        return undefined;
      }
      if (err instanceof ApiError && (err.code === "CODE_EXPIRED" || err.code === "NOT_FOUND")) {
        setPhase({ at: "form" });
        setError(err.message);
        return undefined;
      }
      return err instanceof ApiError ? cryptoErrorMessage(err.code, err.detail, err.message) : "Something went wrong. Try again.";
    }
  }

  const startSend = (a: SavedAddress) => {
    setChosen(a);
    setPrompt(null);
    setAmount("");
    setQuote(undefined);
    setSendRefusal(undefined);
    setError(undefined);
    setView("amount");
  };

  async function review(e: FormEvent) {
    e.preventDefault();
    if (busy || !chosen) return;
    setError(undefined);
    setPrompt(null);
    const micros = centsToMicros(amount);
    if (micros === undefined || BigInt(micros) === 0n) return setError("Enter the amount like 50 or 50.25.");
    setBusy(true);
    try {
      setQuote(await postJson<WithdrawQuote>("/withdrawals/quotes", { addressId: chosen.id, amount: micros }));
      setSendRefusal(undefined);
      setView("confirm");
    } catch (err) {
      failBeforeSend(err);
    } finally {
      setBusy(false);
    }
  }

  async function toCode() {
    if (busy || !quote || sendRefusal) return;
    setBusy(true);
    setError(undefined);
    try {
      await requestStepUpCode("withdraw", quote.quoteId);
      setView("code");
    } catch (err) {
      failBeforeSend(err);
    } finally {
      setBusy(false);
    }
  }

  async function send(code: string): Promise<string | undefined> {
    if (confirming.current || !quote) return undefined;
    confirming.current = true;
    try {
      const t = await postJson<{ serial: string }>("/withdrawals", { quoteId: quote.quoteId, code });
      router.replace(`/activity/${t.serial}`);
      return undefined; // stays in flight while the page changes
    } catch (err) {
      confirming.current = false;
      if (err instanceof ApiError && err.code === "UNAUTHENTICATED") {
        router.replace("/signin");
        return undefined;
      }
      // Screened again at confirm: refused, and back on Confirm with why. Nothing was sent.
      const refusal = err instanceof ApiError ? cryptoRefusal(err.code, "confirm") : undefined;
      if (refusal && err instanceof ApiError) {
        setSendRefusal({ code: err.code, refusal });
        setView("confirm");
        return undefined;
      }
      if (err instanceof ApiError && err.code === "QUOTE_EXPIRED") {
        setQuote(undefined);
        setView("amount");
        setError(CRYPTO.quoteExpired);
        return undefined;
      }
      return moneyOutFailure(err, "confirm", cryptoErrorMessage);
    }
  }

  const errorLine = error ? (
    <p role="alert" className="app-warn app-note">
      {error}
    </p>
  ) : null;

  if (!allowed || !addresses) {
    return (
      <Screen className="app-col">
        <TopBar back="/settings" />
        {error ? (
          <div className="home-err">{errorLine}</div>
        ) : (
          <p aria-live="polite" className="home-err">
            Loading
          </p>
        )}
      </Screen>
    );
  }

  if (view === "code" && quote) {
    return (
      <Screen className="app-col">
        <TopBar />
        <StepUpCode purpose="withdraw" subjectId={quote.quoteId} submitLabel={`Send ${usdText(quote.amount)}`} onSubmit={send} onBack={() => setView("confirm")} />
      </Screen>
    );
  }

  if (view === "confirm" && quote) {
    const to = quote.address.label ?? "New address";
    const actions =
      sendRefusal?.code === "SCREENING_UNAVAILABLE"
        ? [
            { label: "Try again", onClick: () => setSendRefusal(undefined) },
            { label: "Back to addresses", quiet: true, onClick: toList },
          ]
        : [{ label: "Back to addresses", onClick: toList }];
    return (
      <Screen className="app-col">
        <TopBar />
        <div className="app-viewin" key="confirm">
          <div className="flowhead">
            <h1>Confirm</h1>
            <button type="button" className="stl-btn stl-btn-quiet" onClick={() => setView("amount")}>
              Edit
            </button>
          </div>
          <p className="co-big">
            <Amount value={toUsd(quote.amount)} size="hero" />
          </p>
          <p className="lede">
            <b>You send {quote.display.amount} USDC on Base</b> to {to} {quote.address.address}
          </p>
          <dl className="kv">
            <div>
              <dt>To</dt>
              <dd>
                {to}, <span className="addrm">{quote.address.address}</span>
              </dd>
            </div>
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
              <dd>Usually under a minute</dd>
            </div>
          </dl>
          <p className="small">{CRYPTO.confirmNote}</p>
          {sendRefusal ? <RefusalBox refusal={sendRefusal.refusal} actions={actions} /> : null}
          {errorLine}
          <VerifyPrompt prompt={prompt} />
          <div className="su-foot">
            <Button block disabled={busy || sendRefusal !== undefined} onClick={() => void toCode()}>
              {`Send ${usdText(quote.amount)}`}
            </Button>
          </div>
        </div>
      </Screen>
    );
  }

  if (view === "amount" && chosen) {
    const micros = centsToMicros(amount);
    return (
      <Screen className="app-col">
        <TopBar />
        <form className="app-viewin" key="amount" onSubmit={(e) => void review(e)} noValidate>
          <div className="flowhead">
            <h1>Send to a wallet</h1>
            <button type="button" className="stl-btn stl-btn-quiet" onClick={toList}>
              Cancel
            </button>
          </div>
          <p className="recip">
            To <b>{nameOf(chosen)}</b>, <span className="addrm">{maskAddress(chosen.address)}</span>
          </p>
          <p className="co-entry" aria-live="polite">
            You send {micros !== undefined ? usdText(micros) : "$0"}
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
              setPrompt(null);
            }}
            hint={balance !== undefined ? `In dollars. Available ${usdText(balance)}.` : "In dollars."}
            {...(error ? { error } : {})}
          />
          <VerifyPrompt prompt={prompt} />
          <div className="su-foot">
            <Button type="submit" block disabled={busy}>
              Review
            </Button>
          </div>
        </form>
      </Screen>
    );
  }

  if (view === "add") {
    if (phase.at === "code") {
      const shown = label.trim() || "this address";
      return (
        <Screen className="app-col">
          <TopBar />
          <StepUpCode
            purpose="add_withdraw_address"
            subjectId={phase.pendingId}
            submitLabel="Add address"
            onSubmit={(code) => add(phase.pendingId, code)}
            onBack={() => setPhase({ at: "form" })}
            lede={
              <>
                Settle checked <b>{shown}</b>, <span className="addrm">{maskAddress(address.trim())}</span>. To add it, enter the 6-digit code we just sent you.
              </>
            }
          />
        </Screen>
      );
    }
    if (phase.at === "done") {
      return (
        <Screen className="app-col">
          <TopBar />
          <div className="app-viewin" key="added">
            <div className="flowhead">
              <h1>Add an address</h1>
            </div>
            <p className="title">{addedLine(phase.added.usableFrom)}</p>
            <div className="pfs">
              <AddressRow a={phase.added} />
            </div>
            <p className="small">{CRYPTO.coolingNote}</p>
            <div className="su-foot">
              <Button block onClick={toList}>
                Back to addresses
              </Button>
            </div>
          </div>
        </Screen>
      );
    }
    const refusalActions =
      addRefusal?.code === "SCREENING_UNAVAILABLE"
        ? [
            { label: "Try again", onClick: () => void check() },
            { label: "Back to addresses", quiet: true, onClick: toList },
          ]
        : addRefusal?.code === "ADDRESS_IS_SETTLE_USER"
          ? [
              { label: "Send to a username", onClick: () => router.push("/send") },
              { label: "Use another address", quiet: true, onClick: startAdd },
            ]
          : [{ label: "Use another address", onClick: startAdd }];
    return (
      <Screen className="app-col">
        <TopBar />
        <form className="app-viewin" key="add" onSubmit={(e) => void check(e)} noValidate>
          <div className="flowhead">
            <h1>Add an address</h1>
            <button type="button" className="stl-btn stl-btn-quiet" onClick={toList}>
              Back
            </button>
          </div>
          <Field
            label="Address on Base"
            name="address"
            placeholder="0x…"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={42}
            autoFocus
            value={address}
            onChange={(e) => {
              setAddress(e.target.value);
              setFieldError(undefined);
              setAddRefusal(undefined);
            }}
            {...(fieldError ? { error: fieldError } : { hint: busy ? "Checking this address" : HELP })}
          />
          <Field label="Name it (optional)" name="label" placeholder="Savings wallet" autoComplete="off" maxLength={LABEL_MAX} value={label} onChange={(e) => setLabel(e.target.value)} hint="Only you see this name." />
          {addRefusal ? <RefusalBox refusal={addRefusal.refusal} actions={refusalActions} /> : null}
          {errorLine}
          <div className="su-foot">
            <Button type="submit" block disabled={busy}>
              Check address
            </Button>
          </div>
        </form>
      </Screen>
    );
  }

  return (
    <Screen className="app-col">
      <TopBar back="/settings" />
      <div className="app-viewin" key="list">
        <div className="flowhead">
          <h1>Wallet addresses</h1>
          <Link href="/settings" className="stl-btn stl-btn-quiet">
            Back
          </Link>
        </div>
        <p className="lede">{CRYPTO.lede}</p>
        {addresses.length === 0 ? (
          <>
            <p className="empty-h">No addresses yet</p>
            <p className="small">{CRYPTO.empty}</p>
          </>
        ) : (
          <div className="pfs">
            {addresses.map((a) => (
              <AddressRow key={a.id} a={a} onSend={() => startSend(a)} />
            ))}
          </div>
        )}
        {errorLine}
        <div className="su-foot">
          <Button block onClick={startAdd}>
            Add an address
          </Button>
        </div>
      </div>
    </Screen>
  );
}
