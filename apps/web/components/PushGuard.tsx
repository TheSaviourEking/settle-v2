"use client";

import { useEffect } from "react";
import { dropStaleSubscription } from "../lib/push";

/** Drops a push subscription left in this browser by an earlier sign-in (lib/push.ts). Shows nothing. */
export function PushGuard() {
  useEffect(() => {
    void dropStaleSubscription();
  }, []);
  return null;
}
