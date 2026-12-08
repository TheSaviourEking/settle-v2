import { NextResponse, type NextRequest } from "next/server";

/**
 * The first gate for the signed-in screens: no session cookie, no page. It only checks that a cookie
 * is present. It never decides who the user is or whether the session is good; the API's `/me` does,
 * and a stale cookie is turned away there.
 *
 * The matcher must be a literal, so a new signed-in route is added here as well as under `app/(app)`.
 */
export function middleware(req: NextRequest): NextResponse {
  if (req.cookies.has("settle_session")) return NextResponse.next();
  const url = req.nextUrl.clone();
  url.pathname = "/signin";
  url.search = "";
  return NextResponse.redirect(url);
}

export const config = { matcher: ["/home/:path*", "/links/:path*", "/requests/:path*", "/settings/:path*"] };
