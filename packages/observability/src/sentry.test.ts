import * as Sentry from "@sentry/node";
import { afterEach, describe, expect, it } from "vitest";
import { createSentryReporter, scrubBreadcrumb, scrubEvent, scrubTransaction } from "./sentry.js";

// A syntactically valid placeholder; the injected transport means nothing is ever sent.
const FAKE_DSN = "https://public@o0.ingest.invalid/0";

afterEach(async () => {
  await Sentry.close();
});

describe("scrubEvent", () => {
  it("redacts extra, contexts, request headers and data, and breadcrumbs; drops cookies and authorization", () => {
    const out = scrubEvent({
      type: undefined,
      extra: { token: "t", note: "ada@okafor.studio" },
      contexts: { app: { password: "p" } },
      request: {
        headers: { authorization: "Bearer x", cookie: "s=1", "x-ok": "1" },
        cookies: { s: "1" },
        data: { privateKey: "k" },
      },
      breadcrumbs: [{ message: "hi ada@okafor.studio", data: { apiKey: "k" } }],
      exception: { values: [{ type: "Error", value: "failed for ada@okafor.studio" }] },
    });
    expect(out.exception?.values?.[0]?.value).toBe("failed for a***@okafor.studio");
    expect(out.extra).toEqual({ token: "[redacted]", note: "a***@okafor.studio" });
    expect(out.contexts).toEqual({ app: { password: "[redacted]" } });
    expect(out.request?.headers).toEqual({ "x-ok": "1" });
    expect(out.request?.cookies).toBeUndefined();
    expect(out.request?.data).toEqual({ privateKey: "[redacted]" });
    expect(out.breadcrumbs).toEqual([{ message: "hi a***@okafor.studio", data: { apiKey: "[redacted]" } }]);
  });

  it("strips the request URL's query string and fragment and drops query_string, like the web scrubber", () => {
    const out = scrubEvent({
      type: undefined,
      request: { url: "https://v2.settleme.cash/api/v1/pay/ada?amount=5000000&note=rent#x", query_string: "amount=5000000&note=rent", method: "POST" },
    });
    expect(out.request?.url).toBe("https://v2.settleme.cash/api/v1/pay/ada");
    expect(out.request?.query_string).toBeUndefined();
    expect(out.request?.method).toBe("POST");
    expect(scrubEvent({ type: undefined, request: { url: "https://x.test/v1/readyz" } }).request?.url).toBe("https://x.test/v1/readyz");
  });

  it("drops settle credential headers and any ticket, token, secret or *-key header", () => {
    const headers = {
      "x-settle-ticket": "t", "X-Settle-Test-Key": "k", "x-signup-ticket": "t", "x-access-token": "t",
      "x-client-secret": "s", "x-api-key": "k", "idempotency-key": "k", "x-ok": "1", "x-keyboard": "1",
    };
    const out = scrubEvent({ type: undefined, request: { headers } });
    expect(out.request?.headers).toEqual({ "x-ok": "1", "x-keyboard": "1" });
  });
});

describe("scrubBreadcrumb and transactions", () => {
  it("scrubs query strings from breadcrumbs and transactions", () => {
    const b = scrubBreadcrumb({
      message: "GET https://x.test/pay/ada?amount=5&note=rent#frag failed",
      data: { url: "https://x.test/pay/ada?amount=5", to: "/receipt/1?n=x#y", from: "/a?b=1", status: 200 },
    });
    expect(b.message).toBe("GET https://x.test/pay/ada failed");
    expect(b.data).toEqual({ url: "https://x.test/pay/ada", to: "/receipt/1", from: "/a", status: 200 });

    const reporter = createSentryReporter(FAKE_DSN, { service: "api", env: "ci", transport: () => ({ send: async () => ({}), flush: async () => true }) });
    expect(reporter).toBeDefined();
    const opts = Sentry.getClient()?.getOptions();
    expect(opts?.beforeBreadcrumb).toBeTypeOf("function");
    expect(opts?.beforeSendTransaction).toBeTypeOf("function");
    const tx = opts?.beforeSendTransaction?.(
      {
        type: "transaction",
        request: { url: "https://x.test/pay/ada?amount=5#x", query_string: "amount=5" },
        extra: { token: "t" },
      },
      {},
    ) as { request?: { url?: string; query_string?: string }; extra?: unknown };
    expect(tx.request?.url).toBe("https://x.test/pay/ada");
    expect(tx.request?.query_string).toBeUndefined();
    expect(tx.extra).toEqual({ token: "[redacted]" });
  });
});

// An outgoing identity check carries a government-record name and date of birth in its query (the vendor documents
// only GET). Every place Sentry copies an outgoing URL's query must lose it.
const ID_QUERY = "?bvn=22345678901&first_name=Adaeze&last_name=Okafor&dob=1991-03-14";
const ID_URL = `https://kyc.vendor.test/api/v1/kyc/bvn${ID_QUERY}`;
const LEAKS = ["Adaeze", "Okafor", "1991-03-14", "first_name", "dob="];
const expectNoIdentity = (v: unknown): void => {
  const text = JSON.stringify(v);
  for (const leak of LEAKS) expect(text, leak).not.toContain(leak);
};

describe("outgoing request queries", () => {
  it("a breadcrumb carrying a name and dob in http.query leaves with neither", () => {
    const b = scrubBreadcrumb({
      category: "fetch",
      type: "http",
      data: { method: "GET", url: ID_URL, "http.query": ID_QUERY, "http.fragment": "#dob=1991-03-14", "url.query": ID_QUERY, "url.full": ID_URL, "http.url": ID_URL, status_code: 200 },
    });
    expectNoIdentity(b);
    expect(b.data).toEqual({ method: "GET", url: "https://kyc.vendor.test/api/v1/kyc/bvn", "url.full": "https://kyc.vendor.test/api/v1/kyc/bvn", "http.url": "https://kyc.vendor.test/api/v1/kyc/bvn", status_code: 200 });
  });

  it("an event's breadcrumbs lose the query even if one skipped beforeBreadcrumb", () => {
    const out = scrubEvent({ type: undefined, breadcrumbs: [{ category: "fetch", data: { url: ID_URL, "http.query": ID_QUERY, "http.fragment": "#x" } }] });
    expectNoIdentity(out);
    expect(out.breadcrumbs?.[0]?.data).toEqual({ url: "https://kyc.vendor.test/api/v1/kyc/bvn" });
  });

  it("a transaction's spans and trace context lose the query", () => {
    const out = scrubTransaction({
      type: "transaction",
      transaction: "POST /v1/verify/id",
      contexts: { trace: { trace_id: "t", span_id: "s", data: { "url.full": ID_URL, "url.query": ID_QUERY } } },
      spans: [
        {
          span_id: "s1",
          trace_id: "t",
          start_timestamp: 0,
          description: `GET ${ID_URL}`,
          data: { "http.query": ID_QUERY, "http.fragment": "#x", "url.query": ID_QUERY, "url.full": ID_URL, "http.url": ID_URL, url: ID_URL, "http.method": "GET" },
        },
      ],
    });
    expectNoIdentity(out);
    expect(out.spans?.[0]?.description).toBe("GET https://kyc.vendor.test/api/v1/kyc/bvn");
    expect(out.spans?.[0]?.data).toEqual({ "url.full": "https://kyc.vendor.test/api/v1/kyc/bvn", "http.url": "https://kyc.vendor.test/api/v1/kyc/bvn", url: "https://kyc.vendor.test/api/v1/kyc/bvn", "http.method": "GET" });
  });

  it("what the transport receives carries no identity query from a fetch breadcrumb", async () => {
    const sent: string[] = [];
    const reporter = createSentryReporter(FAKE_DSN, {
      service: "api",
      env: "ci",
      transport: () => ({
        send: async (envelope) => {
          sent.push(JSON.stringify(envelope));
          return {};
        },
        flush: async () => true,
      }),
    });
    Sentry.addBreadcrumb({ category: "fetch", type: "http", data: { method: "GET", url: ID_URL, "http.query": ID_QUERY, status_code: 200 } });
    reporter.capture(new Error("boom"));
    await Sentry.flush(2000);
    const all = sent.join("\n");
    expect(all).toContain("boom");
    expect(all).toContain("kyc.vendor.test/api/v1/kyc/bvn");
    for (const leak of LEAKS) expect(all, leak).not.toContain(leak);
  });
});

describe("createSentryReporter", () => {
  it("sets sendDefaultPii false and scrubs what the injected transport receives", async () => {
    const sent: string[] = [];
    const reporter = createSentryReporter(FAKE_DSN, {
      service: "api",
      env: "ci",
      transport: () => ({
        send: async (envelope) => {
          sent.push(JSON.stringify(envelope));
          return {};
        },
        flush: async () => true,
      }),
    });
    expect(Sentry.getClient()?.getOptions().sendDefaultPii).toBe(false);
    reporter.capture(new Error("boom"), { token: "SUPERSECRET", who: "ada@okafor.studio" });
    await Sentry.flush(2000);
    const all = sent.join("\n");
    expect(all).toContain("boom");
    expect(all).not.toContain("SUPERSECRET");
    expect(all).not.toContain("ada@okafor.studio");
    expect(all).toContain("a***@okafor.studio");
  });

  it("sentry message uses the event as the fingerprint and scrubs extra", async () => {
    const sent: string[] = [];
    const reporter = createSentryReporter(FAKE_DSN, {
      service: "admin",
      env: "ci",
      transport: () => ({
        send: async (envelope) => {
          sent.push(JSON.stringify(envelope));
          return {};
        },
        flush: async () => true,
      }),
    });
    reporter.message("recon.run_degraded", { token: "SUPERSECRET", who: "ada@okafor.studio", n: 3 });
    await Sentry.flush(2000);
    const all = sent.join("\n");
    expect(all).toContain("recon.run_degraded");
    expect(all).toContain('"fingerprint":["recon.run_degraded"]');
    expect(all).toContain('"level":"error"');
    expect(all).toContain('"alert":"true"');
    expect(all).not.toContain("SUPERSECRET");
    expect(all).not.toContain("ada@okafor.studio");
  });
});
