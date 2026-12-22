/**
 * Two addresses, one web app. The site (settleme.cash) has the public pages, payment links and receipts; the app
 * (app.settleme.cash) has sign-up, sign-in, recovery and everything behind sign-in. The session cookie is host-only on
 * the app, so the site never receives it. With only one address configured (local development) nothing is redirected.
 */
export interface Origins {
  /** Empty when one address serves both. */
  site: string;
  app: string;
}

/** The screens a signed-out visitor is sent to sign in from. Every name here is a reserved username (domain/username.ts). */
const SIGNED_IN = ["home", "activity", "cash-out", "requests", "send", "settings", "links", "share", "statements"];
const APP = [...SIGNED_IN, "signin", "signup", "recover", "not-me"];

const first = (path: string): string => path.split("/")[1] ?? "";
export const isAppPath = (path: string): boolean => APP.includes(first(path));
export const needsSession = (path: string): boolean => SIGNED_IN.includes(first(path));

/**
 * The origin of an http or https address, else "". "settleme.cash:443" without a scheme parses, as the scheme
 * "settleme.cash:" with the origin "null", which is no address at all.
 */
export const originOf = (value: string | undefined): string => {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : "";
  } catch {
    return "";
  }
};

/** From WEB_ORIGIN (the app) and SITE_ORIGIN (the site), read by the server at run time. */
export function readOrigins(env: Record<string, string | undefined>): Origins {
  const app = originOf(env["WEB_ORIGIN"]);
  const site = originOf(env["SITE_ORIGIN"]);
  return app && site && app !== site ? { site, app } : { site: "", app: "" };
}

/** The origin a path belongs on when it was asked for on the other address, else undefined. Unknown hosts are left alone. */
export function otherOrigin(o: Origins, host: string | null, path: string): string | undefined {
  if (!o.site || !host) return undefined;
  if (host === new URL(o.site).host) return isAppPath(path) ? o.app : undefined;
  // The app's own "/" is its front door; the console's pages are not the site's (Caddy keeps them off both addresses).
  // Share pictures answer here too: a browser saves a file under a name only from the page's own address.
  if (host === new URL(o.app).host) return path === "/" || first(path) === "admin" || path.startsWith("/og/share/") || isAppPath(path) ? undefined : o.site;
  return undefined;
}
