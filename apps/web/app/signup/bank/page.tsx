"use client";

import { Button, Field, Screen } from "@settle/ui";
import { useRouter } from "next/navigation";
import { useEffect, useId, useState } from "react";
import { TopBar } from "../../../components/TopBar";
import { api, ApiError, postJson } from "../../../lib/api";
import { readFlow, writeFlow, type SignupFlow } from "../../../lib/flow";

interface Bank {
  code: string;
  name: string;
}

export default function BankStep() {
  const router = useRouter();
  const selectId = useId();
  const [flow, setFlow] = useState<SignupFlow>();
  const [banks, setBanks] = useState<Bank[]>([]);
  const [bankCode, setBankCode] = useState("");
  const [account, setAccount] = useState("");
  const [resolved, setResolved] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const f = readFlow();
    if (!f?.ticket) {
      router.replace("/signup");
      return;
    }
    setFlow(f);
    api<{ banks: Bank[] }>("/banks")
      .then((r) => setBanks(r.banks))
      .catch((e: unknown) => setError(e instanceof ApiError ? e.message : "We couldn't load the banks. Try again."));
  }, [router]);

  const reset = () => {
    setResolved(undefined);
    setError(undefined);
  };

  async function check() {
    if (!flow || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const r = await postJson<{ accountName: string }>(
        "/banks/resolve",
        { bankCode, accountNumber: account },
        { "x-settle-ticket": flow.ticket },
      );
      setResolved(r.accountName);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  function confirm() {
    if (!flow || !resolved) return;
    const bank = banks.find((b) => b.code === bankCode);
    writeFlow({
      ...flow,
      bankCode,
      accountNumber: account,
      accountName: resolved,
      ...(bank ? { bankName: bank.name } : {}),
    });
    router.push("/signup/username");
  }

  const ready = bankCode !== "" && /^\d{10}$/.test(account);

  return (
    <Screen className="app-col">
      <TopBar back="/signup" />
      <div className="su app-viewin">
        <div className="su-prog" aria-hidden="true">
          <i style={{ width: "75%" }} />
        </div>
        <h1 className="title">Your bank account</h1>
        <p className="lede">Your bank is how we know it&apos;s you. We check your name with them, and it&apos;s where your cash outs go.</p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (ready && !resolved) void check();
          }}
          noValidate
        >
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
                reset();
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
              reset();
            }}
            {...(error ? { error } : { hint: "10 digits, as your bank shows it." })}
          />
          {resolved ? (
            <div className="app-cfm">
              <p className="app-cfm-q">The name on this account</p>
              <p className="app-cfm-name">{resolved}</p>
              <div className="app-cfm-actions">
                <Button block onClick={confirm}>
                  Yes, that&apos;s me
                </Button>
                <Button variant="quiet" onClick={reset}>
                  Not me, change it
                </Button>
              </div>
            </div>
          ) : (
            <div className="su-foot">
              <Button type="submit" block disabled={!ready || busy}>
                Check account
              </Button>
            </div>
          )}
        </form>
      </div>
    </Screen>
  );
}
