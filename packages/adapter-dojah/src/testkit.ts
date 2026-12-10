import type { Logger } from "@settle/ports";
import { readFileSync } from "node:fs";
import { createDojah, type DojahConfig } from "./index.js";

/**
 * A recorded answer: status, content type and body as the vendor's docs show them. Every fixture carries its
 * source and the label "from docs, verify on staging"; constructed ones say which staging call replaces them.
 */
export type Recorded = { _label: string; _source: string; _origin: string; status: number; contentType: string; body: unknown };

export const fixture = (name: string): Recorded => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")) as Recorded;

/** The fixture's body, for tests that vary one field of a recorded shape. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const bodyOf = (name: string): any => structuredClone(fixture(name).body);

const respond = (status: number, contentType: string, body: unknown): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": contentType, uuid: "req-0001" } });

/** The recorded fixture as a fetch answer. */
export const recorded = (name: string): Response => {
  const f = fixture(name);
  return respond(f.status, f.contentType, f.body);
};

/** A JSON answer with any status (the vendor documents most error statuses without a body). */
export const json = (body: unknown, status = 200): Response => respond(status, "application/json; charset=utf-8", body);

export type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Call = { url: URL; init: RequestInit; body: any };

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

/** The call that matches, or the test fails here. */
export function callTo(calls: Call[], pathname?: string, index = 0): Call {
  const c = (pathname === undefined ? calls : calls.filter((x) => x.url.pathname === pathname))[index];
  if (!c) throw new Error(`no call ${index} to ${pathname ?? "any path"}`);
  return c;
}

/** Never answers: rejects only when the adapter's deadline aborts the request. */
export const hang: Handler = (_url, init) =>
  new Promise<Response>((_res, rej) => init.signal?.addEventListener("abort", () => rej(init.signal?.reason ?? new DOMException("aborted", "AbortError"))));

/** Every log line, as JSON text, so a test can search it for anything that must never be logged. */
export function capture(): { log: Logger; lines: string[] } {
  const lines: string[] = [];
  const rec = (event: string, fields?: Record<string, unknown>) => lines.push(JSON.stringify([event, fields ?? {}]));
  const log: Logger = { info: rec, warn: rec, error: rec, child: () => log };
  return { log, lines };
}

export const API_KEY = "test_sk_NEVER_LOG_THIS";
export const APP_ID = "test-app-id-0001";
/** Short, so the timeout tests finish quickly; the default is 10 s. */
export const TEST_TIMEOUT_MS = 50;

export function makeDojah(h: Handler, extra: Partial<DojahConfig> = {}) {
  const f = fakeFetch(h);
  const d = createDojah({ apiKey: API_KEY, appId: APP_ID, fetch: f.fetch, timeoutMs: TEST_TIMEOUT_MS, ...extra });
  return { ...d, calls: f.calls };
}

export const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
