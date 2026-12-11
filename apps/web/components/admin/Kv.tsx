import type { ReactNode } from "react";

/** One row of a key-value list (`.kv` in the drawing). `num` right-aligns money in light tabular figures. */
export function Kv({ k, children, num }: { k: ReactNode; children: ReactNode; num?: boolean }) {
  return (
    <div>
      <dt>{k}</dt>
      <dd {...(num ? { className: "num" } : {})}>{children}</dd>
    </div>
  );
}

/** A timeline (`.tl`): when, what, and a line of detail. `wait` draws a hollow dot for something not finished. */
export function Timeline({ label, items }: { label: string; items: Array<{ key: string; at: string; title: string; detail?: string; state?: "done" | "wait" | "bad" }> }) {
  return (
    <ol className="tl" aria-label={label}>
      {items.map((e) => (
        <li key={e.key} className={e.state ?? "done"}>
          <time>{e.at}</time>
          <span>
            <b>{e.title}</b>
            {e.detail ? <span className="d">{e.detail}</span> : null}
          </span>
        </li>
      ))}
    </ol>
  );
}
