"use client";

import { Amount, Coin } from "@settle/ui";
import { useEffect, useRef, useState } from "react";
import { PAYER_SOMEONE } from "../lib/copy";
import { toUsd } from "../lib/money";
import type { Arrival } from "../lib/useActivity";

const reducedMotion = (): boolean =>
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The coin's turn is 1.4 s and it is edge-on at 45%: the Mark changes there. */
const FLIP_HALF_MS = 630;
/** The numbers wait for the line above them to be read. */
const ROLL_DELAY_MS = 500;

const time = (iso: string): string => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/**
 * The money-arrives moment. The coin turns from Settle's mark to this payment's Mark, the amount
 * rolls up on the Settle curve, and the balance rolls to its new value. With reduced motion there is
 * no turn and no roll: the final state is simply there.
 */
export function Arrive({ arrival, onDone }: { arrival: Arrival; onDone: () => void }) {
  const [reduced] = useState(reducedMotion);
  const [seed, setSeed] = useState(reduced ? arrival.serial : "settle");
  const [rolled, setRolled] = useState(reduced);
  const dialog = useRef<HTMLDivElement>(null);
  const done = useRef<HTMLButtonElement>(null);

  // Focus moves into the moment and goes back to where it was when it is dismissed.
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    dialog.current?.focus();
    return () => before?.focus();
  }, []);

  useEffect(() => {
    if (reduced) return;
    const turn = setTimeout(() => setSeed(arrival.serial), FLIP_HALF_MS);
    const roll = setTimeout(() => setRolled(true), ROLL_DELAY_MS);
    return () => {
      clearTimeout(turn);
      clearTimeout(roll);
    };
  }, [reduced, arrival.serial]);

  const amount = toUsd(arrival.amount);
  const balance = arrival.balance === undefined ? undefined : toUsd(arrival.balance);
  const before = balance === undefined ? undefined : toUsd((balance - amount).toString());
  const who = arrival.payerName?.trim() || undefined;
  const first = who?.split(/\s+/)[0];

  function onKeyDown(e: React.KeyboardEvent): void {
    if (e.key === "Escape") onDone();
    // Two stops inside the moment: the dialog itself and Done. Keep Tab from leaving it.
    if (e.key === "Tab") {
      e.preventDefault();
      (document.activeElement === done.current ? dialog.current : done.current)?.focus();
    }
  }

  return (
    <div
      ref={dialog}
      className={`arr${rolled ? " arr-on" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label="Money arrives"
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <div className="arr-col">
        <div aria-live="polite">
          <p className="arr-who">
            {who ? <b>{who}</b> : PAYER_SOMEONE} paid you
          </p>
          <div className="arr-plus">
            <span aria-hidden="true">+</span>
            <Amount value={rolled ? amount : toUsd("0")} size="hero" />
          </div>
        </div>
        <div className="arr-seal">
          <span role="img" aria-label={`Payment mark for ${arrival.serial}`}>
            <Coin seed={seed} size={104} flip={!reduced} />
          </span>
          <div className="arr-sn">
            <p className="arr-serial">{arrival.serial}</p>
            <p className="arr-why">{first ? `${first}'s` : "The"} receipt carries the same mark.</p>
          </div>
        </div>
        <div className="arr-rule" />
        <div className="arr-rl">
          <span>Your dollars</span>
          <span>{time(arrival.createdAt)}</span>
        </div>
        {balance !== undefined && before !== undefined ? (
          <div className="arr-bal" aria-live="polite">
            <Amount value={rolled ? balance : before} size="hero" />
          </div>
        ) : null}
        <p className="arr-lede">It's yours to keep in dollars.</p>
        <div className="arr-actions">
          <button ref={done} type="button" className="stl-btn stl-btn-primary" onClick={onDone}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
