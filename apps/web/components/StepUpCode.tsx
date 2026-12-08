"use client";

import { Button, Field } from "@settle/ui";
import { useRouter } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";
import { ApiError, requestStepUpCode, type StepUpPurpose } from "../lib/api";

export interface StepUpCodeProps {
  purpose: StepUpPurpose;
  subjectId: string;
  /** The submit button's label, such as "Send $50.00". */
  submitLabel: string;
  /**
   * Called with the 6 digits. Return the message to show when it failed: the code stays in the field and the
   * button comes back. Return nothing when the flow has moved on (a new page, or another step): the button
   * stays disabled until this screen goes away, so a second tap cannot submit again.
   */
  onSubmit: (code: string) => Promise<string | undefined>;
  onBack: () => void;
  /** The line above the field. Defaults to "Enter the 6-digit code we just sent you." */
  lede?: ReactNode;
  /** Extra lines under the field, such as a cash-out's rate hold clock. */
  children?: ReactNode;
}

/**
 * The step-up step shared by every money-out confirm: "Confirm it's you", the 6-digit code field, the
 * submit button and "Send a new code". The code was requested on the screen before (`requestStepUpCode`).
 */
export function StepUpCode({ purpose, subjectId, submitLabel, onSubmit, onBack, lede, children }: StepUpCodeProps) {
  const router = useRouter();
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (code.length !== 6) return setError("Enter the 6 digits we sent you.");
    setBusy(true);
    setError(undefined);
    const message = await onSubmit(code);
    if (message === undefined) return; // moved on: stays disabled while the screen changes
    setError(message);
    setBusy(false);
  }

  async function resend() {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await requestStepUpCode(purpose, subjectId);
      setNotice("Sent again.");
    } catch (e) {
      if (e instanceof ApiError && e.code === "UNAUTHENTICATED") return router.replace("/signin");
      setError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="app-viewin" onSubmit={(e) => void submit(e)} noValidate>
      <div className="flowhead">
        <h1>Confirm it's you</h1>
        <button type="button" className="stl-btn stl-btn-quiet" onClick={onBack}>
          Back
        </button>
      </div>
      <p className="lede">{lede ?? "Enter the 6-digit code we just sent you."}</p>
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
      {children}
      <div className="su-foot">
        <Button type="submit" block disabled={busy}>
          {submitLabel}
        </Button>
        <Button variant="quiet" disabled={busy} onClick={() => void resend()}>
          Send a new code
        </Button>
      </div>
    </form>
  );
}
