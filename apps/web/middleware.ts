import { NextResponse, type NextRequest } from "next/server";
import { needsSession, otherOrigin, readOrigins } from "./lib/hosts";
import { signInPath } from "./lib/returnTo";

/** The console's session cookie (admin-api sets it). Host-only, Secure, HttpOnly: the browser enforces the prefix. */
const ADMIN_COOKIE = "__Host-settle_admin";
/** The console pages a signed-out admin may open. */
const ADMIN_OPEN = ["/admin/signin", "/admin/join"];

const isOpen = (path: string): boolean => ADMIN_OPEN.some((p) => path === p || path.startsWith(`${p}/`));

function redirect(req: NextRequest, pathname: string): NextResponse {
  const url = req.nextUrl.clone();
  const [path = "/", search = ""] = pathname.split("?");
  url.pathname = path;
  url.search = search;
  return NextResponse.redirect(url);
}

/**
 * The first gate for the signed-in screens: no session cookie, no page. It only checks that a cookie
 * is present. It never decides who the user is or whether the session is good; the API's `/me` does,
 * and a stale cookie is turned away there. The console works the same way with its own cookie and
 * admin-api's `/me`; its sign-in and join pages are open.
 *
 * Before that, a page asked for on the wrong address (`lib/hosts.ts`) is sent to the right one, so old links and typed
 * addresses keep working. A new signed-in or sign-up route is added to the lists there as well as under `app/`.
 */
export function middleware(req: NextRequest): NextResponse {
  const path = req.nextUrl.pathname;
  if (path === "/admin" || path.startsWith("/admin/")) {
    if (isOpen(path) || req.cookies.has(ADMIN_COOKIE)) return NextResponse.next();
    return redirect(req, "/admin/signin");
  }
  const origins = readOrigins(process.env);
  const host = req.headers.get("host");
  const other = otherOrigin(origins, host, path);
  if (other) {
    // Only the path and query are the visitor's; the address is ours. Set one by one, "//evil.example" stays a path.
    const url = new URL(other);
    url.pathname = path;
    url.search = req.nextUrl.search;
    return NextResponse.redirect(url);
  }
  const signedIn = req.cookies.has("settle_session");
  // The app has no landing page of its own.
  if (path === "/" && origins.app && host === new URL(origins.app).host) return redirect(req, signedIn ? "/home" : "/signin");
  return signedIn || !needsSession(path) ? NextResponse.next() : redirect(req, signInPath(path));
}

// Paths with a dot are files and are skipped, except the Marks at /m/, which belong to the site like any page.
export const config = { matcher: ["/((?!_next/|api/|.*\\.).*)", "/m/:path*"] };
