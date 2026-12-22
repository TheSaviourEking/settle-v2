"use client";

import { markGeometry } from "@settle/ui";
import { useEffect, useId, useRef } from "react";

const R = 96;
const THICK = 7;
const PI = Math.PI;

/** One face's Mark. The coin's own ring is the bezel, so the Mark's is dropped. */
function Art({ seed, size, scale }: { seed: string; size: number; scale?: number }) {
  const { paths, bezel } = markGeometry(seed, size);
  return (
    <g className="st-dc-art" {...(scale ? { transform: `scale(${scale})` } : {})}>
      {(bezel ? paths.slice(0, -1) : paths).map((d, i) => (
        <path key={i} d={d} pathLength={1} style={{ "--i": i + 1 } as React.CSSProperties} />
      ))}
    </g>
  );
}

const reduced = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The drawn coin, turned in 2D (`DrawnCoin` in settle-site.html): the face narrows and a rim shows, on a spring.
 * `interactive`: drag it, or use the left and right arrow keys. Otherwise `side` says which face shows: the back is
 * turned to, the front is put back at once. With no JavaScript it is a still coin.
 */
export function TurningCoin(p: {
  front: string;
  back: string;
  size: number;
  /** Words around the back's edge. */
  letter?: string;
  interactive?: boolean;
  side?: "front" | "back";
  /** `load`: draws itself once as the page opens. false: not drawn yet; it draws when this turns true. */
  drawn?: boolean | "load";
  label: string;
  onTouch?: () => void;
}) {
  const { side = "front", drawn = true, interactive = false } = p;
  const id = useId();
  const host = useRef<HTMLDivElement>(null);
  const coin = useRef<{ to: (target: number) => void; put: (a: number) => void } | null>(null);
  const touched = useRef(p.onTouch);
  touched.current = p.onTouch;
  const first = useRef(true);

  useEffect(() => {
    const el = host.current;
    const face = el?.querySelector<SVGGElement>(".st-dc-face");
    const rim = el?.querySelector<SVGPathElement>(".st-dc-rim");
    const front = el?.querySelector<SVGGElement>(".st-dc-front");
    const back = el?.querySelector<SVGGElement>(".st-dc-back");
    if (!el || !face || !rim || !front || !back) return;
    let a = side === "back" ? PI : 0;
    let v = 0;
    let target = a;
    let k = 100;
    let c = 12.4;
    let frame = 0;
    let last = 0;

    const draw = () => {
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      const up = cos >= 0;
      const w = Math.max(Math.abs(cos), 0.002);
      const x = ((up ? 1 : -1) * THICK * sin) / 2;
      face.setAttribute("transform", `matrix(${w.toFixed(4)} 0 0 1 ${x.toFixed(2)} 0)`);
      front.style.display = up ? "" : "none";
      back.style.display = up ? "none" : "";
      el.dataset["side"] = up ? "front" : "back";
      el.classList.toggle("edge", w < 0.07);
      const rx = (R * w).toFixed(2);
      rim.setAttribute(
        "d",
        Math.abs(sin) < 0.012
          ? ""
          : `M${x.toFixed(2)} -${R}L${(-x).toFixed(2)} -${R}A${rx} ${R} 0 0 ${-x < x ? 0 : 1} ${(-x).toFixed(2)} ${R}L${x.toFixed(2)} ${R}`,
      );
    };
    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const steps = Math.max(1, Math.ceil(dt / 0.004));
      for (let i = 0; i < steps; i++) {
        v += ((-k * (a - target) - c * v) * dt) / steps;
        a += (v * dt) / steps;
      }
      const done = Math.abs(a - target) < 0.0015 && Math.abs(v) < 0.02;
      if (done) {
        a = target;
        v = 0;
      }
      draw();
      frame = done ? 0 : requestAnimationFrame(tick);
    };
    const stop = () => {
      cancelAnimationFrame(frame);
      frame = 0;
    };
    const put = (to: number) => {
      stop();
      a = target = to;
      v = 0;
      draw();
    };
    const spring = (to: number, speed: number) => {
      if (reduced()) return put(to);
      target = to;
      v = speed;
      if (!frame) {
        last = performance.now();
        frame = requestAnimationFrame(tick);
      }
    };
    coin.current = {
      put,
      to: (t) => {
        k = 64;
        c = 11.2;
        spring(t, 0);
      },
    };
    if (!interactive) return stop;

    let drag: { x: number; a: number; w: number; seen: Array<[number, number]> } | null = null;
    const down = (e: PointerEvent) => {
      if (e.button > 0) return;
      stop();
      el.setPointerCapture(e.pointerId);
      drag = { x: e.clientX, a, w: el.getBoundingClientRect().width || 200, seen: [[performance.now(), a]] };
      touched.current?.();
    };
    const move = (e: PointerEvent) => {
      if (!drag) return;
      const now = performance.now();
      a = drag.a + ((e.clientX - drag.x) / (drag.w * 0.6)) * PI;
      drag.seen.push([now, a]);
      while (drag.seen.length > 2 && now - (drag.seen[0]?.[0] ?? now) > 90) drag.seen.shift();
      draw();
    };
    const up = () => {
      if (!drag) return;
      const from = drag.seen[0];
      const to = drag.seen[drag.seen.length - 1];
      drag = null;
      const speed = from && to && performance.now() - to[0] < 70 && to[0] - from[0] > 8 ? ((to[1] - from[1]) / (to[0] - from[0])) * 1000 : 0;
      const flung = Math.max(-26, Math.min(26, speed));
      spring(Math.round((a + flung * 0.2) / PI) * PI, flung);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      e.preventDefault();
      touched.current?.();
      spring(Math.round(target / PI) * PI + (e.key === "ArrowRight" ? PI : -PI), v);
    };
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    el.addEventListener("keydown", key);
    return () => {
      stop();
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      el.removeEventListener("keydown", key);
    };
    // Set up once: `side` is left out on purpose and followed by the effect below.
  }, [interactive]);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (side === "back") coin.current?.to(PI);
    else coin.current?.put(0);
  }, [side]);

  const cls = ["st-dc", drawn === "load" ? "drawing" : "", drawn === false ? "undrawn" : ""].filter(Boolean).join(" ");
  const ring = 2 * PI * 84.4;
  return (
    <div
      ref={host}
      className={cls}
      data-side={side}
      style={{ "--dl": Math.max(1.9, (p.size / 200) * 1.04).toFixed(3) } as React.CSSProperties}
      aria-label={interactive ? `${p.label}. Drag, or use the left and right arrow keys, to turn it.` : p.label}
      {...(interactive ? { role: "button", tabIndex: 0, "aria-roledescription": "coin" } : { role: "img" })}
    >
      <svg viewBox="-100 -100 200 200" aria-hidden="true" focusable="false">
        <path className="st-dc-rim" />
        <g className="st-dc-face">
          <g className="st-dc-front" style={side === "back" ? { display: "none" } : {}}>
            <circle r={R} className="st-dc-ring" pathLength={1} style={{ "--i": 0 } as React.CSSProperties} />
            <Art seed={p.front} size={p.size} />
          </g>
          <g className="st-dc-back" style={side === "back" ? {} : { display: "none" }}>
            <circle r={R} className="st-dc-ring" />
            {p.letter ? (
              <>
                <defs>
                  <path id={id} d="M0 -84.4A84.4 84.4 0 1 1 -.01 -84.4" />
                </defs>
                <circle r={78} />
                <text>
                  <textPath href={`#${id}`} textLength={(ring * 0.997).toFixed(1)} lengthAdjust="spacing">
                    {p.letter.replace(/ /g, " ")}
                  </textPath>
                </text>
              </>
            ) : null}
            <Art seed={p.back} size={p.size} {...(p.letter ? { scale: 0.75 } : {})} />
          </g>
        </g>
      </svg>
    </div>
  );
}
