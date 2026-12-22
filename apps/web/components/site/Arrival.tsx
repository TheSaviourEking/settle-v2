"use client";

import { Amount, Mark, MarkSvg } from "@settle/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { toUsd } from "../../lib/money";
import { TurningCoin } from "./TurningCoin";

const SERIAL = "STL-4Q7K-2291";
/** When each step of the moment starts, in ms: the notice, the amount, the coin draws, it turns, the balance, the words. */
const STEPS = [80, 700, 1830, 3530, 4280, 5380] as const;
const DONE = STEPS.length;

/**
 * "When the money arrives", as an example payment. The server sends it finished, so it reads without JavaScript and
 * with motion reduced; otherwise it plays once when it scrolls into view, and again on Replay.
 */
export function Arrival() {
  const [step, setStep] = useState<number>(DONE);
  const card = useRef<HTMLDivElement>(null);
  const timers = useRef<Array<ReturnType<typeof setTimeout>>>([]);

  const clear = () => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
  };
  const play = useCallback(() => {
    clear();
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return setStep(DONE);
    setStep(0);
    timers.current = STEPS.map((ms, i) => setTimeout(() => setStep(i + 1), ms));
  }, []);

  useEffect(() => {
    const el = card.current;
    if (!el || !("IntersectionObserver" in window) || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    setStep(0);
    const seen = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        seen.disconnect();
        play();
      },
      { threshold: 0.4 },
    );
    seen.observe(el);
    return () => {
      seen.disconnect();
      clear();
    };
  }, [play]);

  const cls = ["st-demo", "st-v-moment", step === 0 ? "rs" : "", ...STEPS.map((_, i) => (step > i ? `s${i + 1}` : ""))].filter(Boolean).join(" ");
  return (
    <div>
      <div ref={card} className={cls} role="group" aria-label="Example: a payment arriving in Settle">
        <div className="st-demo-top">
          <span className="st-logo">
            <MarkSvg seed="settle" size={16} />
            Settle
          </span>
          <span>settleme.cash</span>
        </div>
        <div className="st-notif" aria-hidden="true">
          <span className="st-appic">
            <MarkSvg seed="settle" size={20} />
          </span>
          <b>Settle</b>
          <span className="st-when">now</span>
          <span className="st-nb">Hans paid you $400 · Logo</span>
        </div>
        <p className="st-who">
          <b>Hans Becker</b> paid you
        </p>
        <div className="st-plus">
          <span aria-hidden="true">+</span>
          {/* Every digit has somewhere to roll from; it is hidden until the roll starts. */}
          <Amount value={toUsd(step >= 2 ? "400000000" : "199990000")} size="hero" />
        </div>
        <div className="st-arr-seal">
          <div className="st-arr-coin">
            <TurningCoin front="settle" back={SERIAL} size={104} side={step >= 4 ? "back" : "front"} drawn={step >= 3} label={`Payment mark for ${SERIAL}`} />
          </div>
          <div className="st-arr-sn">
            <p className="st-sn">{SERIAL}</p>
            <p className="st-why">Hans&apos;s receipt carries the same mark.</p>
          </div>
        </div>
        <div className="st-rule" />
        <div className="st-rule-label">
          <span>Your dollars</span>
          <span>12:04</span>
        </div>
        <div className="st-bal">
          <Amount value={toUsd(step >= 5 ? "1648500000" : "1248500000")} size="hero" />
        </div>
        <p className="st-meta">Logo design, from Berlin. It&apos;s yours to keep in dollars or cash out.</p>
      </div>
      <div className="st-demo-foot">
        <span>Example payment</span>
        <button type="button" className="st-linkish" onClick={play}>
          Replay
        </button>
      </div>
    </div>
  );
}

/** Someone's Mark with their name, as the app shows people. */
export function Person({ seed, name, line }: { seed: string; name: string; line: string }) {
  return (
    <div className="st-wid">
      <Mark seed={seed} size={40} framed />
      <span>
        <b>{name}</b>
        {line}
      </span>
    </div>
  );
}
