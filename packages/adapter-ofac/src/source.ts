import { createHash, type Hash } from "node:crypto";
import { ok, unknown, type Outcome } from "@settle/contracts";
import { sameSanctionsListVersion, type SanctionsEntry, type SanctionsListSource, type SanctionsListVersion } from "@settle/ports";
import { extractDigitalCurrencyAddresses } from "./parse.js";

/** The XML export: never the CSV, which truncates entries. */
export const SDN_XML_URL = "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML";
export const HEAD_DEADLINE_MS = 10_000;
/** The whole download (about 30 MB), headers and body: the one exception to the 10 s adapter deadline. */
export const DOWNLOAD_DEADLINE_MS = 120_000;

type FetchListResult = Outcome<{ changed: false; version: SanctionsListVersion } | { changed: true; version: SanctionsListVersion; entries: SanctionsEntry[]; unrecognisedIds: number }>;

/**
 * The published SDN list, from the sanctions list service.
 *  - A HEAD first (10 s), on the service's own host: `redirect: "manual"`, so its validators are never the
 *    redirect target's. Its `Last-Modified` (and `Digest`) equal to `since` → `changed: false`, without a download.
 *    A HEAD with no `Last-Modified`, or one that fails, goes on to the download.
 *  - Then a GET that follows the redirect, within 120 s in all, streamed through one UTF-8 decoder into the parser.
 *  - The version stored with a changed list is the HEAD's. When the HEAD carried a sha-256 `Digest`, the bytes are
 *    hashed; on a mismatch, or a GET in a content encoding other than identity (the bytes on the wire were not the
 *    ones hashed), the entries come back with no `lastModified` or `digest`, so the next pass downloads again.
 *  - A non-2xx answer, a timeout, an abort, a throw or a list that never closes is `unknown`; never `rejected`.
 *  - An aborted `signal` (the worker stopping) ends the call at once.
 * `fetch` defaults to the global one, read at call time.
 */
export function createOfacSdnSource(c: { fetch?: typeof fetch; userAgent?: string; headTimeoutMs?: number; downloadTimeoutMs?: number } = {}): SanctionsListSource {
  const userAgent = c.userAgent ?? "SettleSanctionsSync/1.0";
  const headMs = c.headTimeoutMs ?? HEAD_DEADLINE_MS;
  const downloadMs = c.downloadTimeoutMs ?? DOWNLOAD_DEADLINE_MS;
  const http = (): typeof fetch => c.fetch ?? globalThis.fetch;

  /** The service's own validators, or null when the HEAD failed or was not 2xx/3xx. */
  async function head(signal: AbortSignal | undefined): Promise<{ lastModified: string | null; digest: string | null } | null> {
    const deadline = withDeadline(signal, headMs);
    try {
      const res = await untilAborted(http()(SDN_XML_URL, { method: "HEAD", redirect: "manual", headers: { "user-agent": userAgent }, signal: deadline }), deadline);
      await discard(res);
      if (res.status < 200 || res.status >= 400) return null;
      return { lastModified: res.headers.get("last-modified")?.trim() || null, digest: res.headers.get("digest")?.trim() || null };
    } catch {
      return null;
    }
  }

  async function download(signal: AbortSignal | undefined, validators: { lastModified: string | null; digest: string | null } | null): Promise<FetchListResult> {
    const deadline = withDeadline(signal, downloadMs);
    const expected = sha256Of(validators?.digest ?? null);
    /** The body being read, so a call that ends early can let it go. */
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const work = async (): Promise<FetchListResult> => {
      const res = await http()(SDN_XML_URL, { method: "GET", redirect: "follow", headers: { "user-agent": userAgent, accept: "application/xml" }, signal: deadline });
      if (res.status < 200 || res.status >= 300 || !res.body) {
        await discard(res);
        return unknown(`status ${res.status}`);
      }
      const hash = expected ? createHash("sha256") : null;
      reader = res.body.getReader();
      const parsed = await extractDigitalCurrencyAddresses(decodeUtf8(chunksOf(reader), hash));
      if (!parsed.complete) return unknown("incomplete list");
      // A body in a content encoding was decoded before it was hashed: it cannot be checked against the HEAD's digest.
      const encoding = res.headers.get("content-encoding")?.trim().toLowerCase() || "identity";
      const verified = !expected || (encoding === "identity" && hash !== null && matches(hash, expected));
      const version: SanctionsListVersion = verified
        ? { lastModified: validators?.lastModified ?? null, digest: validators?.digest ?? null, publishDate: parsed.publishDate }
        : { lastModified: null, digest: null, publishDate: parsed.publishDate };
      return ok({ changed: true, version, entries: parsed.entries, unrecognisedIds: parsed.unrecognisedIds });
    };
    try {
      return await untilAborted(work(), deadline);
    } catch {
      // Cancelled, not awaited: the reader and socket are released at once, even for a body that ignores the signal.
      (reader as ReadableStreamDefaultReader<Uint8Array> | null)?.cancel().catch(() => {});
      if (signal?.aborted) return unknown("aborted");
      if (deadline.aborted) return unknown("timeout");
      return unknown("download failed");
    }
  }

  return {
    manifest: { provider: "ofac" },
    async fetchList({ since, signal }) {
      if (signal?.aborted) return unknown("aborted");
      const validators = await head(signal);
      if (signal?.aborted) return unknown("aborted");
      if (validators && since) {
        const current = { ...validators, publishDate: since.publishDate };
        if (sameSanctionsListVersion(current, since)) return ok({ changed: false, version: current });
      }
      return download(signal, validators);
    },
  };
}

/**
 * Decodes a byte stream with one streaming UTF-8 decoder, so a character split across chunks is never corrupted.
 * Each chunk is also fed to `hash`, when given.
 */
export async function* decodeUtf8(body: AsyncIterable<Uint8Array>, hash?: Hash | null): AsyncIterable<string> {
  const decoder = new TextDecoder("utf-8");
  for await (const chunk of body) {
    hash?.update(chunk);
    const text = decoder.decode(chunk, { stream: true });
    if (text) yield text;
  }
  const tail = decoder.decode();
  if (tail) yield tail;
}

/** A reader's chunks, as an async iterable whose `cancel` the caller keeps. */
async function* chunksOf(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncIterable<Uint8Array> {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    yield value;
  }
}

function withDeadline(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Settles with `work`, or rejects as soon as `signal` aborts, even if `work` ignores the signal. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => {});
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    /* only the status and headers are used */
  }
}

/** The sha-256 value of a `Digest` header (`SHA-256=<base64>`, also hex or the `:b64:` form), or null. */
function sha256Of(digest: string | null): string | null {
  if (!digest) return null;
  for (const part of digest.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1 || part.slice(0, eq).trim().toLowerCase() !== "sha-256") continue;
    const value = part.slice(eq + 1).trim().replace(/^:(.*):$/, "$1");
    if (value) return value;
  }
  return null;
}

function matches(hash: Hash, expected: string): boolean {
  const bytes = hash.digest();
  return expected === bytes.toString("base64") || expected.toLowerCase() === bytes.toString("hex");
}
