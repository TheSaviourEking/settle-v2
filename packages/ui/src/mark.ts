/**
 * The Mark: a seeded hairline guilloche. Framework-free port of the prototype
 * (docs/v2/design/settle-app.html: rng, pick, curve, polar, markPaths).
 * Same seed in, same path strings out; keep the arithmetic and call order identical.
 */

type Rng = () => number;
type Point = readonly [number, number];

const TAU = Math.PI * 2;

function rng(str: string): Rng {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  };
}

function pick<T>(r: Rng, a: readonly T[]): T {
  return a[Math.floor(r() * a.length)] as T;
}

function curve(fn: (t: number) => Point, N: number, turns?: number): string {
  const o: string[] = [];
  const T = turns || 1;
  for (let i = 0; i < N; i++) {
    const p = fn((i / N) * TAU * T);
    o.push(p[0].toFixed(1) + " " + p[1].toFixed(1));
  }
  return "M" + o.join("L") + "Z";
}

function polar(rf: (t: number) => number): (t: number) => Point {
  return (t) => {
    const r = rf(t);
    return [r * Math.cos(t), r * Math.sin(t)];
  };
}

export interface MarkGeometry {
  paths: string[];
  /** True when the last path is the outer bezel ring (the coin drops it). */
  bezel: boolean;
}

/** Same seed gives the same geometry at every size; small sizes only drop rings and details. */
export function markGeometry(seed: string, size: number): MarkGeometry {
  const r = rng(String(seed || "settle").trim().toLowerCase());
  const fam = pick(r, [0, 1, 2]);
  const p = pick(r, [5, 6, 7, 8, 9, 10, 11, 12, 14, 16]);
  const q = pick(r, [2, 3, 4, 5]);
  const Lb = pick(r, [4, 5, 6, 7, 8, 9]);
  const amp = 0.18 + r() * 0.2;
  const tw = r() * TAU;
  const p2 = pick(r, [3, 4, 5, 6, 7]);
  const inner = r() > 0.35;
  const bezel = r() > 0.45;
  const alt = r() > 0.5;
  const gap = 40 + r() * 16;
  const tiny = size < 44;
  const L = size < 26 ? 3 : tiny ? Math.min(Lb, 4) : size < 90 ? Math.min(Lb, 6) : Lb;
  const N = tiny ? 150 : size < 90 ? 240 : 360;
  const out: string[] = [];

  if (fam === 0) {
    // interlaced guilloche band
    for (let k = 0; k < L; k++) {
      const ph = tw + (k / L) * TAU;
      out.push(
        curve(
          polar((t) => 66 + 66 * amp * Math.sin(p * t + ph) * (0.62 + 0.38 * Math.cos(q * t))),
          N,
        ),
      );
    }
  } else if (fam === 1) {
    // spirograph: hypotrochoids sharing an outer edge
    const a = 1 - 1 / p;
    const rr = 1 / p;
    for (let k = 0; k < L; k++) {
      const d = rr * (0.35 + (1.9 * (k + 1)) / L);
      const rot = k % 2 ? Math.PI / p : 0;
      const s = 86 / (a + d);
      out.push(
        curve(
          (t) => {
            const u = t + rot;
            return [
              s * (a * Math.cos(u) + d * Math.cos((a / rr) * u)),
              s * (a * Math.sin(u) - d * Math.sin((a / rr) * u)),
            ];
          },
          N,
        ),
      );
    }
  } else {
    // nested petals, like a dial's chapter rings
    for (let k = 0; k < L; k++) {
      const R = 88 - k * (gap / L);
      const ph = alt && k % 2 ? Math.PI / p : 0;
      out.push(
        curve(
          polar((t) => R * (1 + amp * 0.3 * Math.cos(p * t + ph) * (0.8 + 0.2 * Math.cos(q * t + tw)))),
          N,
        ),
      );
    }
  }

  if (!tiny && inner) {
    const L2 = size < 90 ? 2 : 3;
    for (let k = 0; k < L2; k++) {
      const ph = (k / L2) * TAU;
      out.push(curve(polar((t) => 17 + 6 * Math.sin(p2 * t + ph)), Math.max(90, N >> 1)));
    }
  }
  if (!tiny && bezel) out.push(curve(polar(() => 96), 120));

  return { paths: out, bezel: !tiny && bezel };
}

export function markPaths(seed: string, size: number): string[] {
  return markGeometry(seed, size).paths;
}
