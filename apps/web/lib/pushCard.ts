/** Whether Home offers notifications, and remembering "Not now". */
import { pushState, type Device, type PushSettings } from "./push";

/**
 * "yes" only where a press can work and nothing has been decided: the server has a key, and this browser has push and
 * has not been asked. "maybe" while the server's answer is still to come; where the browser alone already says no, the
 * server need not be asked. An iPhone browser tab has no push until Settle is on the home screen: no offer there, the
 * settings page says how.
 */
export function pushOffer(device: Device, dismissed: boolean, settings: PushSettings | undefined): "yes" | "maybe" | "no" {
  // With permission unasked the state is never "on", whatever the key.
  if (dismissed || device.permission !== "default" || pushState("any", device) !== "off") return "no";
  if (!settings) return "maybe";
  return settings.pushKey && settings.pushOwner ? "yes" : "no";
}

/**
 * "Not now" is about this browser, not a person: it holds nothing about anyone, and whoever signs in here next is not
 * offered the card either (Settings has the switch). A cookie, because signing out clears the browser's other storage.
 */
const NAME = "settle_push_card";
/** 400 days, the longest a browser keeps one. */
const KEEP_S = 400 * 24 * 60 * 60;

export function dismissCard(): void {
  document.cookie = `${NAME}=no; path=/; max-age=${KEEP_S}; samesite=lax`;
}

/** Read as Home opens, and renewed then, so that it does not run out. */
export function cardDismissed(): boolean {
  const dismissed = document.cookie.split("; ").includes(`${NAME}=no`);
  if (dismissed) dismissCard();
  return dismissed;
}
