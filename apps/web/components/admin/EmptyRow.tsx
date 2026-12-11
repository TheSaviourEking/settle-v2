import type { ReactNode } from "react";

/** A table's empty state: a title, a line on why, and what to do. */
export function EmptyRow({ cols, title, body, action }: { cols: number; title: string; body: string; action?: ReactNode }) {
  return (
    <tr className="empty">
      <td colSpan={cols}>
        <div className="empty-b">
          <b>{title}</b>
          <p>{body}</p>
          {action}
        </div>
      </td>
    </tr>
  );
}
