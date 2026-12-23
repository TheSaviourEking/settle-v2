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

  it("never reports a not-me link's token, quoted anywhere", () => {
    const token = "NotMeTok3n_abcdefghijklmnopqrstuvwxyz01234";
    const out = scrubWebEvent({
      type: undefined,
      message: `open failed at https://app.x.test/not-me/device?t=${token}`,
      exception: { values: [{ value: `TypeError at /not-me?t=${token}` }] },
      tags: { url: `https://app.x.test/not-me/device?t=${token}` },
    } as ErrorEvent);
    expect(JSON.stringify(out)).not.toContain(token);
    expect(out.message).toContain("/not-me/device");
  });

  it("never reports a not-me link's token in contexts, extra or breadcrumb data, however deep", () => {
    const token = "NotMeTok3n_abcdefghijklmnopqrstuvwxyz01234";
    for (const path of ["/not-me", "/not-me/device"]) {
      const out = scrubWebEvent({
        type: undefined,
        extra: { href: `https://app.x.test${path}?t=${token}`, list: [{ at: `${path}?t=${token}` }] },
        contexts: { nextjs: { request_path: `${path}?t=${token}`, router_path: path }, page: { seen: [`${path}#t=${token}`] } },
        breadcrumbs: [{ category: "console", data: { arguments: [`${path}?t=${token}`] } }],
      } as ErrorEvent);
      expect(JSON.stringify(out), path).not.toContain(token);
      expect(out.contexts?.["nextjs"]).toEqual({ request_path: path, router_path: path });
    }
    // The query goes from the request path whatever the page.
    const pay = scrubWebEvent({ type: undefined, contexts: { nextjs: { request_path: "/ada?amount=5&note=rent" } } } as ErrorEvent);
    expect(pay.contexts?.["nextjs"]).toEqual({ request_path: "/ada" });
  });

  it("never reports an admin join link's token, wherever the URL appears", () => {
    const token = "JoinTok3n_abcdefghijklmnopqrstuvwxyz012345";
    const e = {
      type: undefined,
      transaction: `/admin/join?t=${token}`,
      message: `join failed at https://admin.x.test/admin/join?t=${token}`,
      exception: { values: [{ value: `TypeError at /admin/join?t=${token}&x=1` }] },
      request: { url: `https://admin.x.test/admin/join?t=${token}`, query_string: `t=${token}` },
      breadcrumbs: [
        { category: "navigation", message: `/admin/join?t=${token}`, data: { from: `/admin/join?t=${token}`, to: "/admin" } },
        { category: "fetch", data: { url: `/api/admin/v1/join/options?t=${token}` } },
      ],
      tags: { url: `https://admin.x.test/admin/join?t=${token}` },
    } as unknown as ErrorEvent;
    const out = scrubWebEvent(e);
    expect(JSON.stringify(out)).not.toContain(token);
    expect(out.request?.url).toBe("https://admin.x.test/admin/join");
    expect(out.message).toContain("/admin/join");
  });

  it("strips the join link's fragment too, where the token now travels", () => {
    const token = "FragTok3n_abcdefghijklmnopqrstuvwxyz0123456";
    const e = {
      type: undefined,
      transaction: `/admin/join#t=${token}`,
      message: `join failed at https://admin.x.test/admin/join#t=${token}`,
      exception: { values: [{ value: `TypeError at https://admin.x.test/admin/join#t=${token}` }] },
      request: { url: `https://admin.x.test/admin/join#t=${token}` },
      breadcrumbs: [{ category: "navigation", message: `/admin/join#t=${token}`, data: { from: `/admin/join#t=${token}`, to: "/admin/join" } }],
      tags: { url: `https://admin.x.test/admin/join#t=${token}` },
    } as unknown as ErrorEvent;
    const out = scrubWebEvent(e);
    expect(JSON.stringify(out)).not.toContain(token);
    expect(out.request?.url).toBe("https://admin.x.test/admin/join");
  });
});

