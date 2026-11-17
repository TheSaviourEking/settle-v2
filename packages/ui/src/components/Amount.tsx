"use client";

import { type Usd } from "@settle/contracts";
import { useEffect, useRef, useState } from "react";
import { amountText } from "../format.js";
import { rollDigits, rollDistance } from "../roll.js";

export interface AmountProps {
  value: Usd;
  size: "hero" | "row";
}

const STRIP = Array.from({ length: 30 }, (_, i) => i % 10);
const BASE_MS = 980;

function offset(index: number): string {
  return `translateY(${-index * 1.1}em)`;
}

/** One odometer column. Rests on the middle cycle of a 30-cell strip so it can roll forward. */
function Digit({ digit, changed, place }: { digit: number; changed: boolean; place: number }) {
  const [initial] = useState(digit);
  const strip = useRef<HTMLSpanElement>(null);
  const shown = useRef(digit);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const el = strip.current;
    const from = shown.current;
    if (!el || from === digit) return;
    shown.current = digit;
    clearTimeout(timer.current);
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!changed || reduced) {
      el.style.transition = "none";
      el.style.transform = offset(digit + 10);
      return;
    }
    // Snap to where the column rests, then roll forward; low-order columns travel further and land last.
    const duration = BASE_MS + place * 70;
    el.style.transition = "none";
    el.style.transform = offset(from + 10);
    void el.offsetWidth;
    el.style.transition = `transform ${duration}ms var(--ease-settle) ${place * 24}ms`;
    el.style.transform = offset(from + 10 + rollDistance(from, digit));
    timer.current = setTimeout(() => {
      el.style.transition = "none";
      el.style.transform = offset(digit + 10);
    }, duration + place * 24 + 40);
  }, [digit, changed, place]);

  useEffect(() => () => clearTimeout(timer.current), []);

  return (
    <span className="stl-od" aria-hidden="true">
      <span ref={strip} className="stl-odc" style={{ transform: offset(initial + 10) }}>
        {STRIP.map((n, i) => (
          <span key={i}>{n}</span>
        ))}
      </span>
    </span>
  );
}

/** Thin tabular money numerals that roll like an odometer; only changed positions move. */
export function Amount({ value, size }: AmountProps) {
  const text = amountText(value);
  const previous = useRef(text);
  const cells = rollDigits(previous.current, text);
  useEffect(() => {
    previous.current = text;
  }, [text]);

  const negative = text.startsWith("-");
  const dot = text.lastIndexOf(".");
  const start = negative ? 2 : 1; // skip "-$" or "$"
  const column = (i: number) => text.length - 1 - i; // place counted from the right

  const renderCells = (from: number, to: number) =>
    cells.slice(from, to).map((cell, k) => {
      const i = from + k;
      return /\d/.test(cell.char) ? (
        <Digit key={column(i)} digit={Number(cell.char)} changed={cell.changed} place={column(i)} />
      ) : (
        <span key={column(i)} className="stl-sep">
          {cell.char}
        </span>
      );
    });

  return (
    <span className={`stl-amount stl-amount-${size}`} role="img" aria-label={text}>
      <span className="stl-cur" aria-hidden="true">
        {negative ? "-$" : "$"}
      </span>
      <span className="stl-int">{renderCells(start, dot)}</span>
      <span className="stl-dec">{renderCells(dot, text.length)}</span>
    </span>
  );
}
