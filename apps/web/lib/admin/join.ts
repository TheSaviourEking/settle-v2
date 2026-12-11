/**
 * The invite token from a join link, and the path to put in the address bar instead. Links carry it in the fragment
 * (`/admin/join#t=…`), which a browser never sends to a server, so no access log or proxy keeps it. An older `?t=`
 * link still opens. The token is never logged.
 */
export function joinTokenOf(href: string): { token: string; clean: string } {
  const url = new URL(href);
  const fromHash = new URLSearchParams(url.hash.replace(/^#/, "")).get("t");
  const token = fromHash ?? url.searchParams.get("t") ?? "";
  return { token, clean: url.pathname };
}
