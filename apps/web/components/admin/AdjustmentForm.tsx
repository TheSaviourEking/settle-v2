"use client";

import { useId } from "react";
import { usd } from "../../lib/admin/format";
import { ADJ, adjustmentCheck, needsOwnerAt, plainDollars, previewPostings, TEMPLATE_LABEL, type Template } from "../../lib/admin/recon";

/** What the admin has chosen: the template, the amount as typed, and CONFIRM typed when it is over the case. */
export type AdjustmentValue = { template: Template; text: string; typed: string };

/** The form's start: the first template, the case amount filled in. */
export const initialAdjustment = (templates: readonly Template[], caseAmount: string | null): AdjustmentValue => ({
  template: templates[0] ?? "fee_wallet_sweep",
  text: caseAmount === null ? "" : plainDollars(caseAmount),
  typed: "",
});

type Props = {
  /** The templates this case may use (`templatesFor`); none renders nothing. */
  templates: readonly Template[];
  subject: { username: string | null; holderKey: string };
  /** The case's amount: prefilled, and the ceiling without CONFIRM. */
  caseAmount: string | null;
  /** From /v1/config, in dollars: `adjustmentOwnerAboveUsd` and `adjustmentMaxUsd`. */
  ownerAboveUsd: string | undefined;
  maxUsd: string | undefined;
  /** A move out of suspense: what suspense holds for the wallet, the most it may move. */
  held?: string | null | undefined;
  value: AdjustmentValue;
  onChange: (v: AdjustmentValue) => void;
};

/**
 * The adjustment form inside "Propose an adjustment" (`adjForm` in the drawing): the template, the amount, and the
 * journal entry it would post, leg by leg, built by the domain's `adjustmentEntry` as the admin types. Says whether
 * an Owner must approve it. Nothing here posts: the confirm around it proposes.
 */
export function AdjustmentForm({ templates, subject, caseAmount, ownerAboveUsd, maxUsd, held, value, onChange }: Props) {
  const errId = useId();
  if (templates.length === 0) return null;
  // Holding or writing off a wallet case's difference moves at most the case (the api refuses more).
  const capped = value.template === "holder_surplus" || value.template === "holder_loss";
  const checked = adjustmentCheck({ text: value.text, caseAmount, maxUsd, typed: value.typed, held, capped });
  // The words under the amount when it can't be proposed as typed (not the prompt for an empty field).
  const error = "error" in checked && checked.error !== ADJ.enterAmount ? checked.error : null;
  // Over the case with CONFIRM not typed yet, the legs still show: the words above them say what is missing.
  const typedAmount = "amount" in checked ? checked.amount : checked.over ? overAmount(value.text) : undefined;
  const legs = previewPostings(value.template, { ...subject, amount: typedAmount });

  let preview;
  if (!("amount" in checked) && !checked.over) {
    preview = checked.error === ADJ.enterAmount ? <p className="small">{ADJ.previewEmpty}</p> : null;
  } else if (legs) {
    preview = (
      <>
        <table className="journal">
          <thead>
            <tr>
              <th>Account</th>
              <th className="num">Debit</th>
              <th className="num">Credit</th>
            </tr>
          </thead>
          <tbody>
            {legs.map((l) => (
              <tr key={l.account}>
                <td>{l.account}</td>
                <td className="num">{l.debit ? usd(l.debit) : ""}</td>
                <td className="num">{l.credit ? usd(l.credit) : ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="small" style={{ marginTop: 8 }}>
          {ownerAboveUsd === undefined ? ADJ.unknownApprover : `${typedAmount && needsOwnerAt(typedAmount, ownerAboveUsd) ? ADJ.needsOwner : ADJ.another} ${ADJ.untold}`}
        </p>
      </>
    );
  }

  return (
    <div className="adjf">
      <div className="row">
        {templates.length > 1 ? (
          <label>
            Template
            <span className="sel">
              <select value={value.template} onChange={(e) => onChange({ ...value, template: e.target.value as Template })}>
                {templates.map((t) => (
                  <option key={t} value={t}>
                    {TEMPLATE_LABEL[t]}
                  </option>
                ))}
              </select>
            </span>
          </label>
        ) : (
          <label>
            Template
            <span className="sel">
              <select value={value.template} disabled>
                <option value={value.template}>{TEMPLATE_LABEL[value.template]}</option>
              </select>
            </span>
          </label>
        )}
        <label>
          Amount
          <span className="unit" style={{ width: 160, height: 36 }}>
            <em>$</em>
            <input
              inputMode="decimal"
              aria-label="Amount"
              aria-invalid={error !== null}
              aria-describedby={error !== null ? errId : undefined}
              value={value.text} style={{ fontSize: 20 }} onChange={(e) => onChange({ ...value, text: e.target.value, typed: "" })} />
          </span>
        </label>
      </div>
      <div aria-live="polite" style={{ marginTop: 8 }}>
        {error !== null ? (
          <p className="hint-err" id={errId}>
            {error}
          </p>
        ) : null}
        {checked.over ? (
          <input className="in" aria-label={ADJ.typeConfirm} placeholder="CONFIRM" autoComplete="off" spellCheck={false} value={value.typed} onChange={(e) => onChange({ ...value, typed: e.target.value })} style={{ width: 160, marginBottom: 8 }} />
        ) : null}
        {preview}
      </div>
    </div>
  );
}

/** The amount typed when it is over the case and CONFIRM is not typed yet: the preview still shows its legs. */
function overAmount(text: string): string | undefined {
  const c = adjustmentCheck({ text, caseAmount: null, maxUsd: undefined, typed: "" });
  return "amount" in c ? c.amount : undefined;
}
