"use client";

import { useEffect } from "react";
import { syncPush } from "../lib/push";

/** Brings this browser's push subscription in line with who is signed in (lib/push.ts). Shows nothing. */
export function PushGuard() {
  useEffect(() => {
    void syncPush();
  }, []);
  return null;
}
