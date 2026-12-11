/**
 * The invite token from a join link, and the path to put in the address bar instead. Links carry it in the fragment
 * (`/admin/join#t=…`), which a browser never sends to a server, so no access log or proxy keeps it. Only the fragment
 * is read: a `?t=` in the query string is ignored (and cleared with the rest). The token is never logged.
 */
export function joinTokenOf(href: string): { token: string; clean: string } {
  const url = new URL(href);
  const token = new URLSearchParams(url.hash.replace(/^#/, "")).get("t") ?? "";
  return { token, clean: url.pathname };
}
