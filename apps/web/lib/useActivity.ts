"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api";

export interface Me {
  username: string;
  displayName: string;
  balance: string;
}

export interface ActivityItem {
  serial: string;
  amount: string;
  payerName?: string | null;
  createdAt: string;
}

/** A payment that arrived while the page was open, with the balance as it stood right after it. */
export interface Arrival {
  serial: string;
  amount: string;
  payerName?: string | null;
  createdAt: string;
  balance: string | undefined;
}

export const POLL_MS = 3_000;
const PAGE = 100;

interface Cursor {
  at: string;
  serial: string;
}

/**
 * The home screen's data. Loads the newest activity and the balance, then polls for newer items every
 * 3 s while the tab is visible, using the newest item as the cursor. An item that was not in the first
 * load is announced once (by serial) as an arrival, and the balance is refreshed so it rolls.
 */
export function useActivity() {
  const router = useRouter();
  const [me, setMe] = useState<Me>();
  const [items, setItems] = useState<ActivityItem[]>();
  const [arrivals, setArrivals] = useState<Arrival[]>([]);
  const [error, setError] = useState<string>();
  const seen = useRef(new Set<string>());

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cursor: Cursor | undefined;
    let busy = false;
    let ready = false; // the first load decides what is already known; polling waits for it
    const known = seen.current;

    const failure = (e: unknown): void => {
      if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
      else if (!stopped) setError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
    };

    const newest = (list: ActivityItem[]): void => {
      const last = list.at(-1);
      if (last) cursor = { at: last.createdAt, serial: last.serial };
    };

    async function first(): Promise<void> {
      try {
        const [profile, page] = await Promise.all([
          api<Me>("/me"),
          api<{ items: ActivityItem[] }>("/activity?limit=50"),
        ]);
        if (stopped) return;
        for (const i of page.items) known.add(i.serial);
        newest([...page.items].reverse()); // the first page is newest first
        setMe(profile);
        setItems(page.items);
        ready = true;
        schedule();
      } catch (e) {
        failure(e);
      }
    }

    async function poll(): Promise<void> {
      if (!ready || busy || stopped || document.visibilityState !== "visible") return;
      busy = true;
      try {
        let more = true;
        while (more && !stopped) {
          const q = cursor
            ? `?after_at=${encodeURIComponent(cursor.at)}&after_serial=${cursor.serial}&limit=${PAGE}`
            : `?limit=${PAGE}`;
          const page = await api<{ items: ActivityItem[] }>(`/activity${q}`);
          // With a cursor the page is ascending; without one it is newest first.
          const ascending = cursor ? page.items : [...page.items].reverse();
          const fresh = ascending.filter((i) => !known.has(i.serial));
          for (const i of fresh) known.add(i.serial);
          more = fresh.length > 0 && page.items.length === PAGE;
          if (fresh.length === 0) break;
          newest(ascending);

          let profile: Me | undefined;
          try {
            profile = await api<Me>("/me");
          } catch {
            profile = undefined; // the payment is still shown; the balance catches up on the next load
          }
          if (stopped) return;
          if (profile) setMe(profile);
          // Each arrival shows the balance right after its own payment.
          let running = profile ? BigInt(profile.balance) : undefined;
          const made: Arrival[] = [];
          for (const i of [...fresh].reverse()) {
            made.unshift({ ...i, balance: running?.toString() });
            if (running !== undefined) running -= BigInt(i.amount);
          }
          const newestFirst = [...fresh].reverse();
          setItems((prev) => [...newestFirst, ...(prev ?? [])]);
          setArrivals((prev) => [...prev, ...made]);
        }
      } catch (e) {
        if (e instanceof ApiError && e.code === "UNAUTHENTICATED") failure(e);
        // Any other failure: try again on the next tick.
      } finally {
        busy = false;
      }
    }

    function schedule(): void {
      clearTimeout(timer);
      if (!ready || stopped || document.visibilityState !== "visible") return;
      timer = setTimeout(() => {
        void poll().finally(schedule);
      }, POLL_MS);
    }

    const onVisibility = (): void => {
      if (document.visibilityState === "visible") {
        void poll().finally(schedule);
      } else {
        clearTimeout(timer);
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    void first();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [router]);

  const dismiss = useCallback(() => setArrivals((prev) => prev.slice(1)), []);

  return { me, items, error, arrival: arrivals[0], dismiss };
}
