import { ApiError } from "../api";
import { adminErrorText } from "./copy";

type Detail = Record<string, string>;

/** Where the browser goes. An object so a test can watch it. */
export const nav = {
  to(url: string): void {
    window.location.assign(url);
  },
};

const READS = new Set(["GET", "HEAD"]);

/**
 * Fetches `/api/admin/v1<path>` as the signed-in console (the `__Host-settle_admin` cookie). Every write carries
 * `x-settle-admin: 1`, which with the browser's own Origin is the admin api's CSRF check. Throws `ApiError` (the
 * customer app's) with the console's own copy for the code. An ended session sends the browser to sign in.
 */
export async function adminApi<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  headers.set("accept", "application/json");
  if (init.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (!READS.has(method)) headers.set("x-settle-admin", "1");

  let res: Response;
  try {
    res = await fetch(`/api/admin/v1${path}`, { ...init, method, headers, credentials: "include" });
  } catch {
    throw new ApiError("NETWORK", adminErrorText("NETWORK"), 0);
  }
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  if (!res.ok) {
    const e = (data as { error?: { code?: unknown; message?: unknown; detail?: unknown } } | undefined)?.error;
    const code = typeof e?.code === "string" ? e.code : "UNKNOWN";
    const detail = e?.detail && typeof e.detail === "object" ? (e.detail as Detail) : undefined;
    const said = typeof e?.message === "string" ? e.message : undefined;
    if (code === "ADMIN_SESSION_EXPIRED") nav.to("/admin/signin?expired=1");
    throw new ApiError(code, adminErrorText(code, said, detail), res.status, detail, said);
  }
  return data as T;
}

/** A console write: POST with a JSON body. */
export const adminPost = <T>(path: string, body: unknown = {}): Promise<T> => adminApi<T>(path, { method: "POST", body: JSON.stringify(body) });

/** A query string from the parameters that are set. */
export function query(params: Record<string, string | undefined | null>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  const s = q.toString();
  return s ? `?${s}` : "";
}
