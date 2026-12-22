"use client";

import { useState } from "react";
import { TurningCoin } from "./TurningCoin";

const WORDS = "SETTLE · GET PAID BY ANYONE, ANYWHERE · SETTLE · GET PAID BY ANYONE, ANYWHERE · ";

export function HeroCoin() {
  const [turned, setTurned] = useState(false);
  return (
    <>
      <div className="st-hero-coin">
        <TurningCoin front="settle" back="settle-back" size={440} letter={WORDS} interactive drawn="load" label="Settle's coin" onTouch={() => setTurned(true)} />
      </div>
      <span className={turned ? "st-hero-hint gone" : "st-hero-hint"} aria-hidden="true">
        Drag to turn
      </span>
    </>
  );
}
