/** Copy the web words itself, whatever the API's message says. */
const LOCAL_COPY: Record<string, string> = { CODE_INVALID: "That code isn't right. Try again." };

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

/** Fetches `/api/v1<path>` as the signed-in browser. Throws ApiError on any non-2xx response. */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  headers.set("accept", "application/json");

  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, { ...init, headers, credentials: "include" });
  } catch {
    throw new ApiError("NETWORK", "We couldn't reach Settle. Check your connection and try again.", 0);
  }

  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  if (!res.ok) {
    const e = (data as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
    const code = typeof e?.code === "string" ? e.code : "UNKNOWN";
    const message = LOCAL_COPY[code] ?? (typeof e?.message === "string" ? e.message : "Something went wrong. Try again.");
    throw new ApiError(code, message, res.status);
  }
  return data as T;
}

export const postJson = <T>(path: string, body: unknown, headers?: Record<string, string>): Promise<T> =>
  api<T>(path, { method: "POST", body: JSON.stringify(body), ...(headers ? { headers } : {}) });
