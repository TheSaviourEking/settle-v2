import { NextResponse, type NextRequest } from "next/server";

/** The console's session cookie (admin-api sets it). Host-only, Secure, HttpOnly: the browser enforces the prefix. */
const ADMIN_COOKIE = "__Host-settle_admin";
/** The console pages a signed-out admin may open. */
const ADMIN_OPEN = ["/admin/signin", "/admin/join"];

const isOpen = (path: string): boolean => ADMIN_OPEN.some((p) => path === p || path.startsWith(`${p}/`));

function redirect(req: NextRequest, pathname: string): NextResponse {
  const url = req.nextUrl.clone();
  url.pathname = pathname;
  url.search = "";
  return NextResponse.redirect(url);
}

/**
 * The first gate for the signed-in screens: no session cookie, no page. It only checks that a cookie
 * is present. It never decides who the user is or whether the session is good; the API's `/me` does,
 * and a stale cookie is turned away there. The console works the same way with its own cookie and
 * admin-api's `/me`; its sign-in and join pages are open.
 *
 * The matcher must be a literal, so a new signed-in route is added here as well as under `app/(app)`.
 */
export function middleware(req: NextRequest): NextResponse {
  const path = req.nextUrl.pathname;
  if (path === "/admin" || path.startsWith("/admin/")) {
    if (isOpen(path) || req.cookies.has(ADMIN_COOKIE)) return NextResponse.next();
    return redirect(req, "/admin/signin");
  }
  if (req.cookies.has("settle_session")) return NextResponse.next();
  return redirect(req, "/signin");
}

export const config = { matcher: ["/home/:path*", "/links/:path*", "/requests/:path*", "/settings/:path*", "/admin/:path*"] };
