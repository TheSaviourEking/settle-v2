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
 * The last answer about push, kept for this tab so that a visit to Home can start from it. It belongs to the person it
 * was given to: whoever signs in next in the same tab has none until their own comes.
 */
let last: { username: string; settings: PushSettings } | undefined;

export function rememberAnswer(username: string, settings: PushSettings): void {
  last = { username, settings };
}

export function answerFor(username: string | undefined): PushSettings | undefined {
  return last && last.username === username ? last.settings : undefined;
}

/**
 * "Not now" is about this browser, not a person: it holds nothing about anyone, and whoever signs in here next is not
 * offered the card either (Settings has the switch). A cookie, because signing out clears the browser's other storage.
 * The server sets it (app/(app)/settings/push-card): Safari keeps one written by the page for seven days only.
 */
const NAME = "settle_push_card";
/** Pressed in this tab: it holds even where the server could not be told. */
let pressed = false;

export function dismissCard(): void {
  pressed = true;
  // keepalive: it still goes when the page is closed at once.
  void fetch("/settings/push-card", { method: "POST", keepalive: true }).catch(() => {});
}

export function cardDismissed(): boolean {
  return pressed || document.cookie.split("; ").includes(`${NAME}=no`);
}
