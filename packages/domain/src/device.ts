/**
 * What a sign-in notice calls a device, from the browser's User-Agent. That header is untrusted text, so nothing of it
 * is ever repeated: the answer is put together from the fixed names below, or says only that the device is new.
 */
export const UNKNOWN_DEVICE = "a new device";

/** First match wins: browsers that also claim to be another (every Chromium says Chrome and Safari) come before it. */
const BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bSamsungBrowser\//, "Samsung Internet"],
  [/\b(?:Edg|EdgA|EdgiOS)\//, "Edge"],
  [/\b(?:OPR|OPT)\//, "Opera"],
  [/\b(?:Firefox|FxiOS)\//, "Firefox"],
  [/\b(?:Chrome|CriOS)\//, "Chrome"],
  [/\bVersion\/[\d.]+ (?:Mobile\/\w+ )?Safari\//, "Safari"],
];

const SYSTEMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\(iPhone;/, "iPhone"],
  [/\(iPad;/, "iPad"],
  [/[(;] ?Android\b/, "Android"],
  [/\(Windows NT /, "Windows"],
  // An iPad asking for desktop pages says this too; it can't be told apart.
  [/\(Macintosh;/, "Mac"],
  [/\bCrOS\b/, "ChromeOS"],
  [/\bLinux\b/, "Linux"],
];

/** A page shown inside another app (Android marks it `wv`): whatever browser it names is not the one in use. */
const EMBEDDED = /; wv\)/;

export function describeDevice(userAgent: string): string {
  if (!userAgent.startsWith("Mozilla/5.0 (") || EMBEDDED.test(userAgent)) return UNKNOWN_DEVICE;
  const browser = BROWSERS.find(([re]) => re.test(userAgent))?.[1];
  const system = SYSTEMS.find(([re]) => re.test(userAgent))?.[1];
  if (!browser || !system) return UNKNOWN_DEVICE;
  // Made for one system, and its name is long: said alone it fits a notification's title.
  return browser === "Samsung Internet" ? browser : `${browser} on ${system}`;
}
