"use client";

import { Amount } from "@settle/ui";
import { useId, useState } from "react";
import { usdText } from "../../lib/cashout";
import { centsToMicros, toUsd } from "../../lib/money";
import { feeMicros, holdText, percentText, tierFor, type Pricing } from "../../lib/site";
import { dailyText } from "../../lib/verify";

const PRESETS = ["50", "100", "400", "1500"];

/** Type an amount, see the fee and what is left to become naira, from the fees and limits in effect. */
export function Calculator({ pricing }: { pricing: Pricing }) {
  const id = useId();
  const [text, setText] = useState("400");
  const micros = centsToMicros(text);
  const top = pricing.tiers[pricing.tiers.length - 1];
  const min = pricing.minUsd;
  const problem =
    micros === undefined || BigInt(micros) === 0n
      ? "Type an amount in dollars."
      : min !== null && BigInt(micros) < BigInt(min)
        ? `The smallest cash-out is ${dailyText(min)}.`
        : top && BigInt(micros) > BigInt(top.dailyUsd)
          ? `That's above the highest daily limit, ${dailyText(top.dailyUsd)}.`
          : undefined;
  const amount = problem ? "0" : (micros ?? "0");
  const fee = feeMicros(amount, pricing.feeBps);
  const left = (BigInt(amount) - BigInt(fee)).toString();
  const tier = problem ? undefined : tierFor(amount, pricing.tiers);

  return (
    <div className="st-calc">
      <div className="st-calc-in">
        <div className={problem ? "st-fld err" : "st-fld"}>
          <div className="st-lb">
            <label htmlFor={id}>You cash out</label>
            {min !== null ? <span>Minimum {dailyText(min)}</span> : null}
          </div>
          <div className="st-inp big">
            <span className="st-pre" aria-hidden="true">
              $
            </span>
            <input id={id} inputMode="decimal" autoComplete="off" maxLength={12} value={text} aria-invalid={problem ? true : undefined} aria-describedby={`${id}-help`} onChange={(e) => setText(e.target.value.replace(/[^\d.,]/g, ""))} />
          </div>
          <p className="st-help" id={`${id}-help`} aria-live="polite">
            {problem}
          </p>
        </div>
        <div className="st-presets" role="group" aria-label="Example amounts">
          {PRESETS.map((a) => (
            <button key={a} type="button" aria-pressed={micros === centsToMicros(a)} onClick={() => setText(a)}>
              ${Number(a).toLocaleString("en-US")}
            </button>
          ))}
        </div>
        {tier ? (
          <p className="st-calc-tier">
            {tier.tier === 1 ? "Within" : "Needs"} <b>Tier {tier.tier}</b>, up to {dailyText(tier.dailyUsd)} a day.
            {tier.open ? "" : " It isn't open yet."}
          </p>
        ) : null}
      </div>
      <div className="st-calc-out">
        <p className="st-lbl">Turned into naira for you</p>
        <div className={problem ? "st-calc-fig dim" : "st-calc-fig"} data-testid="calc-left">
          <Amount value={toUsd(left)} size="hero" />
        </div>
        <dl className="st-kv">
          <div>
            <dt>You cash out</dt>
            <dd>{usdText(amount)}</dd>
          </div>
          <div>
            <dt>Settle&apos;s fee, {percentText(pricing.feeBps)}%</dt>
            <dd>{usdText(fee)}</dd>
          </div>
        </dl>
        <p className="st-calc-note">
          The app shows today&apos;s rate and the exact naira before you confirm, and holds both for {holdText(pricing.quoteTtlSeconds)}.
        </p>
      </div>
    </div>
  );
}
