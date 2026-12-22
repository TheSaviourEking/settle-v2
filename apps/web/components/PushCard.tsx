"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { api, ApiError } from "../lib/api";
import { thisDevice, turnOnPush, type PushSettings } from "../lib/push";
import { cardDismissed, dismissCard, pushOffer } from "../lib/pushCard";

/** A settings read that has had no answer by now is given up on, and the held place closes. */
const TIMEOUT_MS = 5_000;

type Card =
  | { show: "no" }
  /** Its place is kept, unseen, until the server has answered. */
  | { show: "held" }
  | { show: "offer"; key: string; owner: string };

/** Whether there is a card to show. A failed read shows none. */
export function usePushCard(): [Card, (next: Card) => void] {
  const [card, setCard] = useState<Card>({ show: "no" });
  // Before the first paint: coming back to Home, the activity is already loaded and the place must be there with it.
  useLayoutEffect(() => {
    let stopped = false;
    const dismissed = cardDismissed();
    if (pushOffer(thisDevice(false), dismissed, undefined) === "no") return;
    setCard({ show: "held" });
    api<PushSettings>("/notifications", { signal: AbortSignal.timeout(TIMEOUT_MS) })
      .then((s) => {
        if (stopped) return;
        const yes = pushOffer(thisDevice(false), dismissed, s) === "yes";
        setCard(yes && s.pushKey && s.pushOwner ? { show: "offer", key: s.pushKey, owner: s.pushOwner } : { show: "no" });
      })
      .catch(() => {
        if (!stopped) setCard({ show: "no" });
      });
    return () => {
      stopped = true;
    };
  }, []);
  return [card, setCard];
}

const BLOCKED = "Notifications are blocked in this browser. You can allow them in your browser's settings.";

/**
 * The offer of notifications. The browser's question appears only on the press. It says they are on only once this
 * browser has been registered.
 */
export function PushCard({ card: [card, setCard], onGone }: { card: ReturnType<typeof usePushCard>; onGone: () => void }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [on, setOn] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [said, setSaid] = useState("");
  const inFlight = useRef(false);
  const box = useRef<HTMLElement>(null);

  // "Turn on" goes once it is on or blocked: the keyboard is left on the card, not on nothing.
  useEffect(() => {
    if (on || blocked) box.current?.focus();
  }, [on, blocked]);

  if (card.show === "no") return null;

  function away(remember: boolean) {
    if (inFlight.current) return;
    if (remember) dismissCard();
    setCard({ show: "no" });
    onGone();
  }

  async function turnOn() {
    if (card.show !== "offer" || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setSaid("");
    try {
      // Nothing is awaited before this: the browser asks for permission only on the press itself.
      await turnOnPush(card.key, card.owner);
      if (Notification.permission === "granted") {
        setOn(true);
        setSaid("Notifications are on for this device.");
      } else if (Notification.permission === "denied") {
        setBlocked(true);
        setSaid(BLOCKED);
      } else {
        setSaid("Notifications weren't turned on.");
      }
    } catch (e) {
      if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
      else setSaid(`Notifications weren't turned on. ${e instanceof ApiError ? e.message : "Something went wrong. Try again."}`);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <section ref={box} tabIndex={-1} className={`nudge${card.show === "held" ? " is-held" : ""}`} aria-labelledby="nudge-h">
      <h2 id="nudge-h" className="nudge-h">
        Know the moment you're paid
      </h2>
      {on ? null : (
        <>
          <p className="small">Get a notification on this device when money arrives.</p>
          <div className="btns">
            {blocked ? (
              <button type="button" className="stl-btn stl-btn-line" onClick={() => away(false)}>
                Close
              </button>
            ) : (
              <>
                {/* aria-disabled, not disabled: a disabled button drops the keyboard's focus. */}
                <button type="button" className="stl-btn stl-btn-primary" aria-busy={busy} aria-disabled={busy} onClick={() => void turnOn()}>
                  Turn on
                </button>
                <button type="button" className="stl-btn stl-btn-quiet" aria-disabled={busy} onClick={() => away(true)}>
                  Not now
                </button>
              </>
            )}
          </div>
        </>
      )}
      {/* Always here, so that its words are announced when they appear. */}
      <p role="status" className="small">
        {said}
      </p>
    </section>
  );
}
