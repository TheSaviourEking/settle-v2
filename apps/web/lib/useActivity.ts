"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api";
import type { PayoutStatus } from "./cashout";
import type { WalletStatus } from "./copy";
import { signInPath } from "./returnTo";

export interface Me {
  username: string;
  displayName: string;
  balance: string;
  walletStatus: WalletStatus;
  /** The admin switches, for Home's paused banner. */
  paused?: { sends: boolean; payouts: boolean };
}

export interface ActivityItem {
  /** Absent only in old fixtures: treated as money received. */
  kind?: "received" | "cash_out" | "sent" | "withdrawal";
  serial: string;
  amount: string;
  payerName?: string | null;
  /** "Cash out to GTBank ···6789" for a cash-out. */
  label?: string | null;
  /** A cash-out's outcome for display; null for money received. */
  status?: PayoutStatus | null;
  createdAt: string;
}

/** Money leaving the balance: a cash-out, a send or a withdrawal. None of these is an arrival. */
export const isMoneyOut = (i: ActivityItem): boolean => i.kind === "cash_out" || i.kind === "sent" || i.kind === "withdrawal";

/** Whether money has ever come in: any item that is not money out, or a balance above zero. Cash out and Send open after that. */
export const hasHadFirstPayment = (items: ActivityItem[], balance: string): boolean => items.some((i) => !isMoneyOut(i)) || BigInt(balance) > 0n;

/**
 * Whether Home shows Cash out and Send as not open yet. Only once the account and its activity have both
 * loaded and no money has ever come in: while loading, nothing is claimed, so an existing user never sees it flash.
 */
export const firstPaymentGate = (me: Me | undefined, items: ActivityItem[] | undefined): boolean =>
  me !== undefined && items !== undefined && !hasHadFirstPayment(items, me.balance);

/** A cash-out that has not settled yet: its row (and the balance) can still change. */
export const isOpenMoneyOut = (i: ActivityItem): boolean =>
  isMoneyOut(i) && (i.status === "on_its_way" || i.status === "delayed" || i.status === "coming_back" || i.status === "checking");

/** An open cash-out is watched for this long, then left alone: the status page and a reload still show the truth. */
export const OPEN_WATCH_MS = 10 * 60_000;

export type OpenWatch = Map<string, { status: ActivityItem["status"]; since: number }>;

/**
 * Compares the newest page with the cash-outs being watched. A watched one that changed status is
 * returned (and re-tracked while still open); one that settled, fell out of the fetched window or has
 * been watched past OPEN_WATCH_MS is dropped, so the polling always ends.
 */
export function reconcileOpen(open: OpenWatch, page: ActivityItem[], now: number): ActivityItem[] {
  const byId = new Map(page.map((i) => [i.serial, i]));
  const changed: ActivityItem[] = [];
  for (const [serial, w] of [...open]) {
    const i = byId.get(serial);
    if (!i || now - w.since >= OPEN_WATCH_MS) {
      open.delete(serial);
      continue;
    }
    if (i.status === w.status) continue;
    changed.push(i);
    if (isOpenMoneyOut(i)) open.set(serial, { status: i.status, since: w.since });
    else open.delete(serial);
  }
  return changed;
}

/**
 * Balance right after each received item in `fresh` (oldest first), working back from `now`. A cash-out
 * in the span is undone going back unless it never left the balance; only received items get an entry.
 */
export function balancesAfter(fresh: ActivityItem[], now: bigint): Map<string, bigint> {
  const out = new Map<string, bigint>();
  let running = now;
  for (const i of [...fresh].reverse()) {
    if (isMoneyOut(i)) {
      if (i.status !== "back_in_balance") running += BigInt(i.amount);
    } else {
      out.set(i.serial, running);
      running -= BigInt(i.amount);
    }
  }
  return out;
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
    const open: OpenWatch = new Map(); // cash-outs that had not settled when last seen
    const track = (list: ActivityItem[]): void => {
      for (const i of list) if (isOpenMoneyOut(i) && !open.has(i.serial)) open.set(i.serial, { status: i.status, since: Date.now() });
    };

    const failure = (e: unknown): void => {
      if (stopped) return;
      // The page under it may be sending them there too, and either answer can come last: both ask for the same way back.
      if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace(signInPath(window.location.pathname));
      else setError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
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
        track(page.items);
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
        // A cash-out that was open when last seen can have settled since: re-read the newest page for its status.
        if (open.size > 0) {
          const page = await api<{ items: ActivityItem[] }>("/activity?limit=50");
          if (stopped) return;
          const changedList = reconcileOpen(open, page.items, Date.now());
          if (changedList.length > 0) {
            const changed = new Map(changedList.map((i) => [i.serial, i]));
            setItems((prev) => prev?.map((i) => changed.get(i.serial) ?? i));
            meStale = true; // a cash-out that came back changes the balance: fetched on the next tick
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
          track(fresh);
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
          // Each arrival shows the balance right after its own payment. A cash-out is not an arrival.
          const after = profile ? balancesAfter(fresh, BigInt(profile.balance)) : undefined;
          const made: Arrival[] = fresh
            .filter((i) => !isMoneyOut(i))
            .map((i) => ({ ...i, balance: after?.get(i.serial)?.toString() }));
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
