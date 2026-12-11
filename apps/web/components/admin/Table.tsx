import type { ReactNode } from "react";

/** One column head. `right` for money and counts. */
export function Th({ children, right, className }: { children?: ReactNode; right?: boolean; className?: string }) {
  const cls = [right ? "r" : "", className ?? ""].filter(Boolean).join(" ");
  return (
    <th scope="col" {...(cls ? { className: cls } : {})}>
      {children}
    </th>
  );
}

/**
 * The console's table: hairline rows, a sticky head and decimal-aligned money. `free` lets it grow with the page
 * instead of scrolling in its own box.
 */
export function Table({ head, children, free, label }: { head: ReactNode; children: ReactNode; free?: boolean; label?: string }) {
  return (
    <div className={free ? "tw free" : "tw"}>
      <table className="t" {...(label ? { "aria-label": label } : {})}>
        <thead>
          <tr>{head}</tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
