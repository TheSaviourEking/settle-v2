import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { sanctionsSourceConformance } from "@settle/fakes/conformance";
import type { SanctionsListVersion } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { decodeUtf8 } from "./source.js";
import { createOfacSdnSource, DOWNLOAD_DEADLINE_MS, HEAD_DEADLINE_MS, SDN_XML_URL } from "./index.js";

const BYTES = new Uint8Array(readFileSync(new URL("./fixtures/sdn-sample.xml", import.meta.url)));
const SHA = createHash("sha256").update(BYTES).digest("base64");
const LM = "Mon, 07 Dec 2026 15:02:11 GMT";
const S3 = "https://ofac-sls-prod.s3.amazonaws.test/exports/2026-12-07/SDN.XML?X-Amz-Signature=abc";

type Call = { url: string; method: string; headers: Headers; redirect: RequestInit["redirect"]; signal: AbortSignal | undefined };
type Answer = Response | ((call: Call) => Response | Promise<Response>);

/** A stub fetch: `head` answers HEAD, `get` answers GET. Records every call. Never the network. */
function stub(o: { head?: Answer; get?: Answer } = {}) {
  const calls: Call[] = [];
  const f = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const call: Call = { url: String(input), method: init.method ?? "GET", headers: new Headers(init.headers), redirect: init.redirect, signal: init.signal ?? undefined };
    calls.push(call);
    const a = call.method === "HEAD" ? (o.head ?? headAnswer()) : (o.get ?? body());
    return typeof a === "function" ? a(call) : a.clone();
  };
  return { fetch: f as typeof fetch, calls };
}

/** The SLS host's own answer to HEAD: a redirect to S3, with or without validators. */
const headAnswer = (headers: Record<string, string> = { "last-modified": LM }) => new Response(null, { status: 302, headers: { location: S3, ...headers } });
/** The final (S3) answer to the GET, streamed in the given byte chunks. */
function body(chunks: Uint8Array[] = [BYTES], headers: Record<string, string> = { "last-modified": "Tue, 08 Dec 2026 01:00:00 GMT", etag: '"s3-etag"' }, status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(ch);
      c.close();
    },
  });
  return new Response(stream, { status, headers });
}
function split(bytes: Uint8Array, sizes: () => number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; ) {
    const n = Math.max(1, sizes());
    out.push(bytes.slice(i, i + n));
    i += n;
  }
  return out;
}
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** A fetch that never answers until its signal aborts (and then rejects with the signal's reason). */
const hangUntilAborted = (seen?: { signals: AbortSignal[] }) =>
  ((_u: string, init: RequestInit = {}) =>
    new Promise((_res, rej) => {
      if (init.signal) seen?.signals.push(init.signal);
      init.signal?.addEventListener("abort", () => rej(init.signal?.reason));
    })) as unknown as typeof fetch;

const since = (lastModified: string | null, digest: string | null = null): SanctionsListVersion => ({ lastModified, digest, publishDate: "12/07/2026" });

async function okChanged(r: Awaited<ReturnType<ReturnType<typeof createOfacSdnSource>["fetchList"]>>) {
  expect(r.kind).toBe("ok");
  if (r.kind !== "ok" || !r.value.changed) throw new Error(`expected a changed list, got ${JSON.stringify(r)}`);
  return r.value;
}

describe("createOfacSdnSource", () => {
  it("downloads the XML export from the sanctions list service and parses it", async () => {
    const s = stub();
    const v = await okChanged(await createOfacSdnSource({ fetch: s.fetch }).fetchList({ since: null }));
    expect(SDN_XML_URL).toBe("https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML");
    expect(s.calls.map((c) => `${c.method} ${c.url}`)).toEqual([`HEAD ${SDN_XML_URL}`, `GET ${SDN_XML_URL}`]);
    expect(v.entries).toHaveLength(16);
    expect(v.entries[0]).toEqual({ sdnUid: 45314, symbol: "XBT", address: "bc1qardcxz845jw83vgfvcmewhuxa0ag9gchjwmcfd" });
    expect(v.version).toEqual({ lastModified: LM, digest: null, publishDate: "12/07/2026" });
  });

  it("a HEAD with the same Last-Modified and Digest answers unchanged without a GET", async () => {
    const digest = `sha-256=${SHA}`;
    const s = stub({ head: headAnswer({ "last-modified": LM, digest }) });
    const r = await createOfacSdnSource({ fetch: s.fetch }).fetchList({ since: since(LM, digest) });
    expect(r).toEqual({ kind: "ok", value: { changed: false, version: { lastModified: LM, digest, publishDate: "12/07/2026" } } });
    expect(s.calls.map((c) => c.method)).toEqual(["HEAD"]);
    // Same Last-Modified with a stored list that has no digest: unchanged too.
    const s2 = stub({ head: headAnswer({ "last-modified": LM, digest }) });
    expect((await createOfacSdnSource({ fetch: s2.fetch }).fetchList({ since: since(LM) })).kind).toBe("ok");
    expect(s2.calls.map((c) => c.method)).toEqual(["HEAD"]);
    // A different digest, or a different Last-Modified, downloads.
    for (const head of [headAnswer({ "last-modified": LM, digest: "sha-256=other" }), headAnswer({ "last-modified": "Tue, 08 Dec 2026 15:00:00 GMT" })]) {
      const s3 = stub({ head });
      await okChanged(await createOfacSdnSource({ fetch: s3.fetch }).fetchList({ since: since(LM, digest) }));
      expect(s3.calls.map((c) => c.method)).toEqual(["HEAD", "GET"]);
    }
  });

  it("a HEAD without Last-Modified always downloads", async () => {
    for (const prior of [since(LM), since(null), null]) {
      const s = stub({ head: headAnswer({}) });
      const v = await okChanged(await createOfacSdnSource({ fetch: s.fetch }).fetchList({ since: prior }));
      expect(s.calls.map((c) => c.method)).toEqual(["HEAD", "GET"]);
      expect(v.version).toEqual({ lastModified: null, digest: null, publishDate: "12/07/2026" });
    }
    // A stored list with no Last-Modified downloads even when the HEAD has one.
    const s = stub();
    await okChanged(await createOfacSdnSource({ fetch: s.fetch }).fetchList({ since: since(null) }));
    expect(s.calls.map((c) => c.method)).toEqual(["HEAD", "GET"]);
  });

  it("a HEAD that fails, times out or answers 4xx/5xx goes on to the GET", async () => {
    const heads: Answer[] = [
      new Response(null, { status: 404 }),
      new Response(null, { status: 503, headers: { "last-modified": LM } }),
      () => Promise.reject(new TypeError("fetch failed")),
    ];
    for (const head of heads) {
      const s = stub({ head });
      const v = await okChanged(await createOfacSdnSource({ fetch: s.fetch }).fetchList({ since: since(LM) }));
      expect(v.version.lastModified).toBeNull();
      expect(s.calls.map((c) => c.method)).toEqual(["HEAD", "GET"]);
    }
    const slowHead = stub({ head: (c) => new Promise((_r, rej) => c.signal?.addEventListener("abort", () => rej(c.signal?.reason))) });
    const v = await okChanged(await createOfacSdnSource({ fetch: slowHead.fetch, headTimeoutMs: 20 }).fetchList({ since: since(LM) }));
    expect(v.entries).toHaveLength(16);
    // A 200 HEAD is as good as the redirect for its headers.
    const plain = stub({ head: new Response(null, { status: 200, headers: { "last-modified": LM } }) });
    expect(await createOfacSdnSource({ fetch: plain.fetch }).fetchList({ since: since(LM) })).toMatchObject({ kind: "ok", value: { changed: false } });
  });

  it("the stored version is the HEAD's, not the redirect target's", async () => {
    const digest = `SHA-256=${SHA}`;
    const s = stub({ head: headAnswer({ "last-modified": LM, digest }) });
    const v = await okChanged(await createOfacSdnSource({ fetch: s.fetch }).fetchList({ since: null }));
    // The S3 answer had another Last-Modified and an ETag: neither is used.
    expect(v.version).toEqual({ lastModified: LM, digest, publishDate: "12/07/2026" });
    expect(s.calls[0]?.redirect).toBe("manual");
  });

  it("a body whose digest differs from the HEAD is not stored with the HEAD version", async () => {
    const wrong = createHash("sha256").update("another list").digest("base64");
    const s = stub({ head: headAnswer({ "last-modified": LM, digest: `sha-256=${wrong}` }) });
    const v = await okChanged(await createOfacSdnSource({ fetch: s.fetch }).fetchList({ since: null }));
    expect(v.entries).toHaveLength(16);
    expect(v.version).toEqual({ lastModified: null, digest: null, publishDate: "12/07/2026" });
    // The digest's other spellings: hex, and the RFC 9530 colon form, both match the bytes.
    const hex = createHash("sha256").update(BYTES).digest("hex");
    for (const digest of [`sha-256=${hex}`, `sha-256=:${SHA}:`, `md5=abc, SHA-256=${SHA}`]) {
      const ok = stub({ head: headAnswer({ "last-modified": LM, digest }) });
      expect((await okChanged(await createOfacSdnSource({ fetch: ok.fetch }).fetchList({ since: null }))).version).toEqual({ lastModified: LM, digest, publishDate: "12/07/2026" });
    }
  });

  it("the fixture parsed one character per chunk gives the same entries as one chunk", async () => {
    const one = await okChanged(await createOfacSdnSource({ fetch: stub().fetch }).fetchList({ since: null }));
    const perByte = stub({ get: () => body(split(BYTES, () => 1)) });
    expect(await okChanged(await createOfacSdnSource({ fetch: perByte.fetch }).fetchList({ since: null }))).toEqual(one);
    for (const seed of [7, 8, 9]) {
      const rnd = seeded(seed);
      const s = stub({ get: () => body(split(BYTES, () => 1 + Math.floor(rnd() * 97))) });
      expect(await okChanged(await createOfacSdnSource({ fetch: s.fetch }).fetchList({ since: null })), `seed ${seed}`).toEqual(one);
    }
  });

  it("a multi-byte name next to an id, or in an id's symbol, survives any chunk split", async () => {
    const text = new TextDecoder().decode(BYTES);
    const one = await okChanged(await createOfacSdnSource({ fetch: stub().fetch }).fetchList({ since: null }));
    // The hand-added entry's symbol is multi-byte, so a corrupt decode changes the entries, not just a name.
    expect(one.entries.find((e) => e.sdnUid === 990002)).toEqual({ sdnUid: 990002, symbol: "ŁTC", address: "bc1qmultibytefixture0000000000000000000000" });
    for (const [marker, ch] of [["Ł", "Ł"], ["東", "東"], ["λ", "λ"], ["🚀", "🚀"], ["- ŁTC", "Ł"]] as const) {
      const at = Buffer.byteLength(text.slice(0, text.indexOf(marker) + marker.indexOf(ch)), "utf8");
      const width = Buffer.byteLength(ch, "utf8");
      expect(width).toBeGreaterThan(1);
      for (let cut = at + 1; cut < at + width; cut++) {
        // The bytes split inside the character.
        const chunks = [BYTES.slice(0, cut), BYTES.slice(cut)];
        const s = stub({ get: () => body(chunks) });
        expect(await okChanged(await createOfacSdnSource({ fetch: s.fetch }).fetchList({ since: null })), `${ch} cut ${cut - at}`).toEqual(one);
        // And the streaming decoder gives back the exact text, the name included.
        let out = "";
        for await (const part of decodeUtf8((async function* () { yield* chunks; })())) out += part;
        expect(out).toBe(text);
      }
    }
  });

  it("a GET body in a content encoding is never stored with the HEAD's digest", async () => {
    const digest = `sha-256=${SHA}`;
    for (const encoding of ["gzip", "br, gzip"]) {
      const s = stub({ head: headAnswer({ "last-modified": LM, digest }), get: () => body([BYTES], { "content-encoding": encoding }) });
      const v = await okChanged(await createOfacSdnSource({ fetch: s.fetch }).fetchList({ since: null }));
      expect(v.entries).toHaveLength(16);
      expect(v.version, encoding).toEqual({ lastModified: null, digest: null, publishDate: "12/07/2026" });
    }
    // identity is the bytes themselves: checked as usual.
    const plain = stub({ head: headAnswer({ "last-modified": LM, digest }), get: () => body([BYTES], { "content-encoding": "identity" }) });
    expect((await okChanged(await createOfacSdnSource({ fetch: plain.fetch }).fetchList({ since: null }))).version).toEqual({ lastModified: LM, digest, publishDate: "12/07/2026" });
  });

  it("every request sends the User-Agent", async () => {
    const s = stub();
    await createOfacSdnSource({ fetch: s.fetch }).fetchList({ since: null });
    expect(s.calls.map((c) => c.headers.get("user-agent"))).toEqual(["SettleSanctionsSync/1.0", "SettleSanctionsSync/1.0"]);
    const custom = stub();
    await createOfacSdnSource({ fetch: custom.fetch, userAgent: "Custom/2" }).fetchList({ since: null });
    expect(custom.calls.every((c) => c.headers.get("user-agent") === "Custom/2")).toBe(true);
  });

  it("a redirect is followed", async () => {
    const s = stub();
    await okChanged(await createOfacSdnSource({ fetch: s.fetch }).fetchList({ since: null }));
    expect(s.calls.map((c) => `${c.method} ${c.redirect}`)).toEqual(["HEAD manual", "GET follow"]);
  });

  it("a 403 or a 5xx is unknown", async () => {
    for (const status of [403, 404, 500, 503]) {
      const s = stub({ get: () => body([new TextEncoder().encode("<html>denied VENDOR_TEXT</html>")], {}, status) });
      const r = await createOfacSdnSource({ fetch: s.fetch }).fetchList({ since: null });
      expect(r.kind, String(status)).toBe("unknown");
      expect(JSON.stringify(r)).not.toContain("VENDOR_TEXT");
    }
    const thrown = stub({ get: () => Promise.reject(new TypeError("fetch failed")) });
    expect((await createOfacSdnSource({ fetch: thrown.fetch }).fetchList({ since: null })).kind).toBe("unknown");
  });

  it("a body cut off mid-element is unknown", async () => {
    const cut = BYTES.slice(0, new TextDecoder().decode(BYTES).indexOf("<idNumber>0x983a") + 14);
    const s = stub({ get: () => body([cut]) });
    expect((await createOfacSdnSource({ fetch: s.fetch }).fetchList({ since: null })).kind).toBe("unknown");
    // A stream that errors part way is unknown too.
    const broken = stub({
      get: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(BYTES.slice(0, 500));
              c.error(new Error("connection reset"));
            },
          }),
        ),
    });
    expect((await createOfacSdnSource({ fetch: broken.fetch }).fetchList({ since: null })).kind).toBe("unknown");
    // A document that is not the list (another root) is never complete.
    const other = stub({ get: () => body([new TextEncoder().encode("<html><body>maintenance</body></html>")]) });
    expect((await createOfacSdnSource({ fetch: other.fetch }).fetchList({ since: null })).kind).toBe("unknown");
  });

  it("a download past 120 s is unknown", async () => {
    expect(DOWNLOAD_DEADLINE_MS).toBe(120_000);
    expect(HEAD_DEADLINE_MS).toBe(10_000);
    // A body that starts and then stalls: the deadline covers the whole download, not just the headers.
    let cancelled = false;
    const stalls = stub({
      get: () => new Response(new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(BYTES.slice(0, 1000)), cancel: () => void (cancelled = true) })),
    });
    const started = Date.now();
    expect(await createOfacSdnSource({ fetch: stalls.fetch, downloadTimeoutMs: 50 }).fetchList({ since: null })).toEqual({ kind: "unknown", evidence: "timeout" });
    expect(Date.now() - started).toBeLessThan(2_000);
    // The stalled body is cancelled at the deadline.
    expect(cancelled).toBe(true);
    expect((await createOfacSdnSource({ fetch: hangUntilAborted(), headTimeoutMs: 20, downloadTimeoutMs: 50 }).fetchList({ since: null })).kind).toBe("unknown");
  });

  it("an aborted signal ends a download at once with unknown", async () => {
    const seen = { signals: [] as AbortSignal[] };
    const ac = new AbortController();
    const p = createOfacSdnSource({ fetch: hangUntilAborted(seen) }).fetchList({ since: null, signal: ac.signal });
    await new Promise((r) => setTimeout(r, 30));
    const at = Date.now();
    ac.abort();
    expect(await p).toEqual({ kind: "unknown", evidence: "aborted" });
    expect(Date.now() - at).toBeLessThan(100);
    expect(seen.signals.every((s) => s.aborted)).toBe(true);

    // Even a fetch that ignores its signal is cut short.
    const deaf = (() => new Promise(() => {})) as unknown as typeof fetch;
    const ac2 = new AbortController();
    const p2 = createOfacSdnSource({ fetch: deaf }).fetchList({ since: null, signal: ac2.signal });
    await new Promise((r) => setTimeout(r, 30));
    const at2 = Date.now();
    ac2.abort();
    expect((await p2).kind).toBe("unknown");
    expect(Date.now() - at2).toBeLessThan(100);

    // A signal already aborted makes no request.
    const s = stub();
    expect((await createOfacSdnSource({ fetch: s.fetch }).fetchList({ since: null, signal: AbortSignal.abort() })).kind).toBe("unknown");
    expect(s.calls).toEqual([]);
  });
});

describe("an abort while the list downloads", () => {
  for (const deaf of [false, true]) {
    it(deaf ? "ends the call at once even when the body ignores the abort" : "ends the call at once and aborts the GET", async () => {
      // The HEAD answers at once; the GET's body sends some bytes and then stalls.
      let cancelled = false;
      const s = stub({
        get: (call) =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(BYTES.slice(0, 1000));
                if (!deaf) call.signal?.addEventListener("abort", () => c.error(call.signal?.reason));
              },
              cancel() {
                cancelled = true;
              },
            }),
          ),
      });
      const ac = new AbortController();
      const p = createOfacSdnSource({ fetch: s.fetch }).fetchList({ since: null, signal: ac.signal });
      const until = Date.now() + 2_000;
      while (!s.calls.some((c) => c.method === "GET") && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
      expect(s.calls.map((c) => c.method)).toEqual(["HEAD", "GET"]);
      await new Promise((r) => setTimeout(r, 20));
      const at = Date.now();
      ac.abort();
      expect(await p).toEqual({ kind: "unknown", evidence: "aborted" });
      expect(Date.now() - at).toBeLessThan(100);
      expect(s.calls[1]?.signal?.aborted).toBe(true);
      // A body that ignores the abort is cancelled, so its reader and socket are let go at once.
      if (deaf) expect(cancelled).toBe(true);
    });
  }
});

sanctionsSourceConformance(() => createOfacSdnSource({ fetch: stub().fetch }), "OFAC SDN source (stubbed fetch)");
