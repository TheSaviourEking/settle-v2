import { headers } from "next/headers";
import { cache } from "react";
import { linkOrigin } from "./config";
import type { Pricing } from "./site";

/** Where the API lives, as the web server reaches it. Never sent to the browser. */
export const API_ORIGIN = process.env["API_ORIGIN"] ?? "http://localhost:4000";

export interface PublicProfile {
  username: string;
  displayName: string;
  verifiedBank: boolean;
  /** Tier 2 or above. Only this yes or no: the tier itself is never public. */
  identityVerified: boolean;
  /** `YYYY-MM`, or null when the person hides it. */
  memberSince: string | null;
  /** Receipts counted, or null when hidden. */
  paymentsReceived: number | null;
}

export interface PublicLink {
  amount: string | null;
  display: string | null;
  note: string | null;
  status: "open" | "paid" | "closed";
  expiresAt: string | null;
}

export interface Receipt {
  serial: string;
  amount: string;
  display?: string;
  /** Null when the payment matched no payer intent: nobody stated a name. */
  payerName: string | null;
  recipient: { username: string; displayName: string };
  createdAt: string;
}

/** The API said no such thing, or the page could not be shown. */
export class ServerFetchError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`API responded ${status}`);
    this.name = "ServerFetchError";
    this.status = status;
  }
}

/**
 * The visitor's own address for the API's per-IP limits: the request's x-forwarded-for as it arrived,
 * or the platform's IP header. Nothing is appended, so every visitor is limited on their own address
 * and not on the web server's.
 */
async function clientAddress(): Promise<Record<string, string>> {
  const h = await headers();
  const forwarded = h.get("x-forwarded-for") ?? h.get("x-real-ip");
  return forwarded ? { "x-forwarded-for": forwarded } : {};
}

/** The origin payment links are written with, for this request (`linkOrigin`). */
export const requestLinkOrigin = async (): Promise<string> => linkOrigin(process.env, await headers());

/** GET from the API on behalf of the visitor. Returns null for 404; throws ServerFetchError for anything else that is not 2xx. */
export async function apiGet<T>(path: string, signal?: AbortSignal): Promise<T | null> {
  const res = await fetch(`${API_ORIGIN}/v1${path}`, {
    cache: "no-store",
    ...(signal ? { signal } : {}),
    headers: { accept: "application/json", ...(await clientAddress()) },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new ServerFetchError(res.status);
  return (await res.json()) as T;
}

// Cached per request, so a page and its tags ask the API once between them.
export const getProfile = cache((username: string, signal?: AbortSignal): Promise<PublicProfile | null> =>
  apiGet<PublicProfile>(`/public/${encodeURIComponent(username)}`, signal),
);

export const getLink = cache((username: string, slug: string, signal?: AbortSignal): Promise<PublicLink | null> =>
  apiGet<PublicLink>(`/public/${encodeURIComponent(username)}/links/${encodeURIComponent(slug)}`, signal),
);

export const getReceipt = cache((serial: string, signal?: AbortSignal): Promise<Receipt | null> => apiGet<Receipt>(`/receipts/${encodeURIComponent(serial)}`, signal));

/** Fees and limits for the public site; null when they can't be read, so a page says less instead of failing. */
export const getPricing = (): Promise<Pricing | null> => apiGet<Pricing>("/pricing").catch(() => null);
