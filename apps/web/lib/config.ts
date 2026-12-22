import { readOrigins } from "./hosts";

/**
 * The origin payment links are written with. No address is written into code: it is the site's, as the server is
 * configured, and with one address for everything (local development) it is the one the request came in on. The server
 * works it out (`requestLinkOrigin`) and hands it to the browser (`useLinkOrigin`).
 */
export function linkOrigin(env: Record<string, string | undefined>, headers: { get(name: string): string | null }): string {
  const { site } = readOrigins(env);
  if (site) return site;
  const host = headers.get("host");
  return host ? `${headers.get("x-forwarded-proto")?.split(",")[0] || "http"}://${host}` : "";
}

export const hostOf = (origin: string): string => (origin ? new URL(origin).host : "");

/** `host/ada` or `host/ada/<slug>`, as displayed. */
export const linkText = (origin: string, username: string, slug?: string): string => `${hostOf(origin)}/${username}${slug ? `/${slug}` : ""}`;

/** The same link as a URL, for copy and share. */
export const linkUrl = (origin: string, username: string, slug?: string): string => `${origin}/${username}${slug ? `/${slug}` : ""}`;
