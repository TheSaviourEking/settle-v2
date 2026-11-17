"use client";

import { useEffect, useRef, useState } from "react";

/** Copies text and says so, politely. If the browser refuses, it says that instead of pretending. */
export function CopyButton({ text, label = "Copy link", noun = "Link", className = "stl-btn stl-btn-line" }: { text: string; label?: string; noun?: string; className?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 2400);
  }

  return (
    <>
      <button type="button" className={className} onClick={() => void copy()}>
        {label}
      </button>
      <span className="sr" role="status">
        {state === "copied" ? `${noun} copied` : state === "failed" ? "Couldn't copy. Select the text and copy it." : ""}
      </span>
      {state !== "idle" ? (
        <span className="app-copied" aria-hidden="true">
          {state === "copied" ? "Copied" : "Couldn't copy"}
        </span>
      ) : null}
    </>
  );
}
