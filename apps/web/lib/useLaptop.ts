"use client";

import { useSyncExternalStore } from "react";

/** From here Settings shows its list and the open page side by side. Keep in step with `min-width:1024px` in globals.css. */
export const TWO_PANE = "(min-width: 1024px)";

const subscribe = (onChange: () => void): (() => void) => {
  const m = window.matchMedia(TWO_PANE);
  m.addEventListener("change", onChange);
  return () => m.removeEventListener("change", onChange);
};

/** Whether the window is wide enough for two panes. False on the server and for the first paint. */
export const useTwoPane = (): boolean =>
  useSyncExternalStore(
    subscribe,
    () => window.matchMedia(TWO_PANE).matches,
    () => false,
  );
