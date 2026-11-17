"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api";
import type { WalletStatus } from "./copy";

export interface Me {
  username: string;
  displayName: string;
  balance: string;
  walletStatus: WalletStatus;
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

/** A failed first load tries again after 1 s, 2 s, 4 s and so on, never waiting longer than 30 s. */
export const retryDelay = (attempt: number): number => Math.min(1_000 * 2 ** attempt, 30_000);

interface Cursor {
  at: string;
  serial: string;
}

/**
 * The home screen's data. Loads the newest activity and the balance, then polls for newer items every
 * 3 s while the tab is visible, using the newest item as the cursor. An item that was not in the first
 * load is announced once (by serial) as an arrival, and the balance is refreshed so it rolls.
 *
 * A failed first load retries on its own with backoff, and `retry` tries again at once. If the balance
 * could not be fetched during an arrival, it is fetched again on every tick until it succeeds.
 */
export function useActivity() {
  const router = useRouter();
  const [me, setMe] = useState<Me>();
  const [items, setItems] = useState<ActivityItem[]>();
  const [arrivals, setArrivals] = useState<Arrival[]>([]);
  const [error, setError] = useState<string>();
  const seen = useRef(new Set<string>());
  const retryNow = useRef<() => void>(() => {});

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cursor: Cursor | undefined;
    let busy = false;
    let ready = false; // the first load decides what is already known; polling waits for it
    let attempt = 0; // failed first loads so far
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let meStale = false; // /me failed during an arrival; fetch it again until it succeeds
    let settingUp = false; // the wallet is not ready yet; fetch /me on every tick until it is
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
      clearTimeout(retryTimer);
      if (ready || stopped) return;
      try {
        const [profile, page] = await Promise.all([
          api<Me>("/me"),
          api<{ items: ActivityItem[] }>("/activity?limit=50"),
        ]);
        if (stopped) return;
        for (const i of page.items) known.add(i.serial);
        newest([...page.items].reverse()); // the first page is newest first
        setMe(profile);
        settingUp = profile.walletStatus !== "ready";
        setItems(page.items);
        setError(undefined);
        ready = true;
        schedule();
      } catch (e) {
        failure(e);
        if (!stopped && !(e instanceof ApiError && e.code === "UNAUTHENTICATED")) {
          retryTimer = setTimeout(() => void first(), retryDelay(attempt));
          attempt += 1;
        }
      }
    }

    async function poll(): Promise<void> {
      if (!ready || busy || stopped || document.visibilityState !== "visible") return;
      busy = true;
      try {
        // Also while the account is still being set up, so Home's notice goes away once it can receive.
        if (meStale || settingUp) {
          try {
            const profile = await api<Me>("/me");
            if (stopped) return;
            setMe(profile);
            meStale = false;
            settingUp = profile.walletStatus !== "ready";
          } catch {
            /* still failing: the next tick tries again */
          }
        }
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
            profile = undefined; // the payment is still shown; the balance is fetched again on the next tick
            meStale = true;
          }
          if (stopped) return;
          if (profile) {
            setMe(profile);
            settingUp = profile.walletStatus !== "ready";
          }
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

    retryNow.current = () => {
      setError(undefined);
      void first();
    };
    document.addEventListener("visibilitychange", onVisibility);
    void first();
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(retryTimer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [router]);

  const dismiss = useCallback(() => setArrivals((prev) => prev.slice(1)), []);

  const retry = useCallback(() => retryNow.current(), []);

  return { me, items, error, arrival: arrivals[0], dismiss, retry };
}
