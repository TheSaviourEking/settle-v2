import type { ErrorEvent } from "@sentry/nextjs";
import { describe, expect, it } from "vitest";
import { scrubWebEvent, stripQuery } from "./sentryScrub";

describe("scrubWebEvent", () => {
  it("strips query strings and fragments from every URL it carries", () => {
    expect(stripQuery("https://x.test/ada?amount=5000&note=rent#a")).toBe("https://x.test/ada");
    const e = {
      type: undefined,
      request: { url: "https://x.test/r/abc?amount=5000", query_string: "amount=5000", cookies: { a: "b" }, headers: { cookie: "s" } },
      breadcrumbs: [{ message: "navigate", data: { from: "/ada?amount=1", to: "/ada/x?note=hi" } }],
    } as ErrorEvent;
    const out = scrubWebEvent(e);
    expect(out.request).toEqual({ url: "https://x.test/r/abc" });
    expect(out.breadcrumbs?.[0]?.data).toEqual({ from: "/ada", to: "/ada/x" });
  });

  it("redacts emails in messages and secret-looking extras", () => {
    const out = scrubWebEvent({ type: undefined, message: "failed for ada@example.com", extra: { token: "abc" } } as ErrorEvent);
    expect(out.message).not.toContain("ada@example.com");
    expect(out.extra).toEqual({ token: "[redacted]" });
  });
});
