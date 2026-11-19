import * as Sentry from "@sentry/node";
import { afterEach, describe, expect, it } from "vitest";
import { createSentryReporter, scrubBreadcrumb, scrubEvent } from "./sentry.js";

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
});
