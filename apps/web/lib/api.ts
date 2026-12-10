import { unlockTime, usdText } from "./cashout";
import { MONEY_OUT } from "./copy";

type Detail = Record<string, string>;

/** A fact the API sent with the error, when it is a whole number of micro-units. */
const micros = (d: Detail | undefined, key: string): string | undefined => (d?.[key] !== undefined && /^\d{1,30}$/.test(d[key]) ? d[key] : undefined);

/**
 * Copy the web words itself, whatever the API's message says. A function builds it from the error's `detail`.
 * LIMIT_EXCEEDED is not here: its refusal keeps the API's words, which say that getting paid is never paused by a
 * limit, and the pages put the D20 verify line (`verifyPromptOf`) beside it.
 */
export const LOCAL_COPY: Record<string, string | ((detail?: Detail) => string | undefined)> = {
  CODE_INVALID: "That code isn't right. Try again.",
  PAYOUTS_PAUSED: "Cash outs are paused right now. Your dollars are safe.",
  INSUFFICIENT_BALANCE: "That's more than your balance.",
  MONEY_OUT_LOCKED: (d) => (d?.["unlockAt"] ? `Cash-outs and sends unlock at ${unlockTime(d["unlockAt"])}.` : undefined),
  ACCOUNT_FROZEN: MONEY_OUT.frozenRefusal,
  AMOUNT_TOO_SMALL: (d) => {
    const min = micros(d, "minUsd");
    return min === undefined ? undefined : `The smallest cash out is ${usdText(min)}.`;
  },
};

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly detail: Detail | undefined;
  /** The API's own message, when it sent one: `message` may be the web's local copy instead (LOCAL_COPY). */
  readonly apiMessage: string | undefined;
  constructor(code: string, message: string, status: number, detail?: Detail, apiMessage?: string) {
    super(message);
    this.detail = detail;
    this.apiMessage = apiMessage;
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

/** Fetches `/api/v1<path>` as the signed-in browser. Throws ApiError on any non-2xx response. */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  // A FormData upload gets its multipart type (with the boundary) from the browser: never set one here.
  if (init.body !== undefined && !(init.body instanceof FormData) && !headers.has("content-type")) headers.set("content-type", "application/json");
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
    const e = (data as { error?: { code?: unknown; message?: unknown; detail?: unknown } } | undefined)?.error;
    const code = typeof e?.code === "string" ? e.code : "UNKNOWN";
    const detail = e?.detail && typeof e.detail === "object" ? (e.detail as Detail) : undefined;
    const local = LOCAL_COPY[code];
    const said = typeof e?.message === "string" ? e.message : undefined;
    const message = (typeof local === "function" ? local(detail) : local) ?? said ?? "Something went wrong. Try again.";
    throw new ApiError(code, message, res.status, detail, said);
  }
  return data as T;
}

export const postJson = <T>(path: string, body: unknown, headers?: Record<string, string>): Promise<T> =>
  api<T>(path, { method: "POST", body: JSON.stringify(body), ...(headers ? { headers } : {}) });

export type StepUpPurpose = "cash_out" | "send" | "withdraw" | "add_withdraw_address";

/** Asks for a step-up code, bound to (purpose, subjectId), sent to the account's own contact. */
export const requestStepUpCode = (purpose: StepUpPurpose, subjectId: string): Promise<unknown> => postJson("/step-up/code", { purpose, subjectId });
