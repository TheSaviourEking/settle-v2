import { readFileSync } from "node:fs";
import { createOnSwitch, type Logger } from "./index.js";

export const fx = (n: string): string => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const fxJson = (n: string): any => JSON.parse(fx(n));

export const json = (body: unknown, status = 200): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

export type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;
export type Call = { url: URL; init: RequestInit; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

export function fakeFetch(h: Handler): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: (async (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      calls.push({ url, init, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
      return h(url, init);
    }) as typeof fetch,
  };
}

export const CALLBACK = "https://api.settle.test/v1/hooks/onswitch";
export const FEE_RECIPIENT = `0x${"fe".repeat(20)}`;
export const API_KEY = "sk_live_SECRETKEY";

export const makeOnSwitch = (h: Handler, extra: { logger?: Logger; timeoutMs?: number } = {}) => {
  const f = fakeFetch(h);
  const os = createOnSwitch({ baseUrl: "https://api.onswitch.xyz", apiKey: API_KEY, callbackUrl: CALLBACK, feeRecipient: FEE_RECIPIENT, fetch: f.fetch, ...extra });
  return { ...os, calls: f.calls };
};
