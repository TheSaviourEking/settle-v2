"use client";

import { createContext, useContext, type ReactNode } from "react";
import { useActivity } from "../lib/useActivity";
import { Arrive } from "./Arrive";

type Activity = ReturnType<typeof useActivity>;

const Ctx = createContext<Activity | undefined>(undefined);

/**
 * Owns the signed-in session's activity feed for every app screen, so a payment that lands is
 * announced wherever the user is. Screens read the feed with `useAppActivity`.
 */
export function ActivityProvider({ children }: { children: ReactNode }) {
  const activity = useActivity();
  const { arrival, dismiss } = activity;
  return (
    <Ctx.Provider value={activity}>
      {children}
      {arrival ? <Arrive key={arrival.serial} arrival={arrival} onDone={dismiss} /> : null}
    </Ctx.Provider>
  );
}

export function useAppActivity(): Activity {
  const a = useContext(Ctx);
  if (!a) throw new Error("useAppActivity must be used inside the app layout");
  return a;
}
