"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { api, ApiError } from "../lib/api";
import { thisDevice, turnOnPush, type PushSettings } from "../lib/push";
import { answerFor, cardDismissed, dismissCard, pushOffer, rememberAnswer } from "../lib/pushCard";

/** A settings read that has had no answer by now is given up on. */
const TIMEOUT_MS = 10_000;

type Offer = { key: string; owner: string };

const offerFrom = (settings: PushSettings | undefined): Offer | null =>
  settings?.pushKey && settings.pushOwner && pushOffer(thisDevice(false), cardDismissed(), settings) === "yes" ? { key: settings.pushKey, owner: settings.pushOwner } : null;

/**
 * Whether there is a card to show. It is settled once, when Home first draws with a payment received: from the answer
 * in hand then (this visit's, else the last one this person was given), or not at all. An answer that comes later is
 * kept for the next visit, so no card ever goes in or comes out under someone's finger, and no place is held for one.
 * The settings are read on every visit; a failed read changes nothing.
 */
export function usePushCard(username: string | undefined, received: boolean): { offer: Offer | null; away: () => void } {
  const [offer, setOffer] = useState<Offer | null>();
  const fresh = useRef<PushSettings>(undefined);
  const person = useRef(username);
  person.current = username;

  useEffect(() => {
    if (pushOffer(thisDevice(false), cardDismissed(), undefined) === "no") return;
    api<PushSettings>("/notifications", { signal: AbortSignal.timeout(TIMEOUT_MS) })
      .then((s) => {
        fresh.current = s;
        if (person.current) rememberAnswer(person.current, s);
      })
      .catch(() => {});
  }, []);

  // An answer can come before the account it belongs to has loaded.
  useEffect(() => {
    if (username && fresh.current) rememberAnswer(username, fresh.current);
  }, [username]);

  // Set while rendering, so that the card is in the same paint as the payment it follows.
  if (received && offer === undefined) setOffer(offerFrom(fresh.current ?? answerFor(username)));

  return { offer: offer ?? null, away: () => setOffer(null) };
}

const BLOCKED = "Notifications are blocked in this browser. You can allow them in your browser's settings.";

/**
 * The offer of notifications. The browser's question appears only on the press. It says they are on only once this
 * browser has been registered.
 */
export function PushCard({ card: { offer, away }, onGone }: { card: ReturnType<typeof usePushCard>; onGone: () => void }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [on, setOn] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [said, setSaid] = useState("");
  const inFlight = useRef(false);
  /** "Not now" was pressed: an answer to the browser's question that comes later turns nothing on. */
  const declined = useRef(false);
  const box = useRef<HTMLElement>(null);

  // "Turn on" goes once it is on or blocked: the keyboard is left on the card, not on nothing.
  useEffect(() => {
    if (on || blocked) box.current?.focus();
  }, [on, blocked]);

  if (!offer) return null;

  function putAway() {
    away();
    onGone();
  }

  // Also while the browser's question is unanswered, which can be for good.
  function notNow() {
    declined.current = true;
    dismissCard();
    putAway();
  }

  async function turnOn() {
    if (!offer || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setSaid("");
    try {
      // Nothing is awaited before this: the browser asks for permission only on the press itself.
      await turnOnPush(offer.key, offer.owner, () => !declined.current);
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
    <section ref={box} tabIndex={-1} className="nudge" aria-labelledby="nudge-h">
      <h2 id="nudge-h" className="nudge-h">
        Know the moment you're paid
      </h2>
      {on ? null : (
        <>
          <p className="small">Get a notification on this device when money arrives.</p>
          <div className="btns">
            {blocked ? (
              <button type="button" className="stl-btn stl-btn-line" onClick={putAway}>
                Close
              </button>
            ) : (
              <>
                {/* aria-disabled, not disabled: a disabled button drops the keyboard's focus. */}
                <button type="button" className="stl-btn stl-btn-primary" aria-busy={busy} aria-disabled={busy} onClick={() => void turnOn()}>
                  Turn on
                </button>
                <button type="button" className="stl-btn stl-btn-quiet" onClick={notNow}>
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
