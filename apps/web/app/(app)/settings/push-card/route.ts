import { originOf } from "../../../../lib/hosts";

/**
 * "Not now" on Home's notifications card (lib/pushCard.ts). The server sets the cookie because Safari keeps one written
 * by the page for seven days only. It says nothing about anyone. No Domain, so it stays on the app's address, and not
 * HttpOnly, because the page reads it.
 */
const COOKIE = "settle_push_card=no; Path=/; Max-Age=34560000; SameSite=Lax"; // 400 days, the longest a browser keeps one

export function POST(request: Request): Response {
  const origin = originOf(request.headers.get("origin") ?? undefined);
  const app = originOf(process.env["WEB_ORIGIN"]);
  // Only our own page may set it. With no address configured (development), the page's own host.
  const ours = origin !== "" && (app ? origin === app : new URL(origin).host === request.headers.get("host"));
  if (!ours) return new Response(null, { status: 403 });
  return new Response(null, { status: 204, headers: { "set-cookie": origin.startsWith("https:") ? `${COOKIE}; Secure` : COOKIE } });
}
