import { vi } from "vitest";
import type { PublicLink, PublicProfile, Receipt } from "./server";

export const SLUG = "k7q2m9xd";
export const SERIAL_NO = "STL-4Q7K-2291";
export const ADA: PublicProfile = { username: "ada", displayName: "Ada Okonkwo", verifiedBank: true, identityVerified: false, memberSince: null, paymentsReceived: null };
export const LINK: PublicLink = { amount: "400000000", display: "$400.00", note: "Logo design", status: "open", expiresAt: null };
export const RECEIPT: Receipt = { serial: SERIAL_NO, amount: "400000000", payerName: "Hans Becker", recipient: { username: "ada", displayName: "Ada Okonkwo" }, createdAt: "2026-11-16T12:04:00.000Z" };

/** Stands in for the API, and records every request the server makes: any host, so an outside one is seen. */
export function fakeApi(o: { profile?: PublicProfile; link?: PublicLink; receipt?: Receipt; fail?: boolean; hang?: boolean } = {}): string[] {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: { signal?: AbortSignal }) => {
    const url = String(input);
    calls.push(url);
    if (o.hang) return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    if (o.fail) return new Response("Error: boom at db.ts:1", { status: 500 });
    const path = new URL(url).pathname;
    const body =
      path === "/v1/public/ada" ? (o.profile ?? ADA) : path === `/v1/public/ada/links/${SLUG}` ? (o.link ?? LINK) : path === `/v1/receipts/${SERIAL_NO}` ? (o.receipt ?? RECEIPT) : undefined;
    return body ? Response.json(body) : new Response("{}", { status: 404 });
  });
  return calls;
}
