"use client";

/** The one-line confirmation after a change (`.toast` in the drawing). */
export function Toast({ message }: { message: string | null }) {
  return (
    <div className={message ? "toast on" : "toast"} role="status" aria-live="polite">
      {message}
    </div>
  );
}
