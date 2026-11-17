import { describe, expect, it } from "vitest";
import { normalizeIp } from "../middleware/clientIp.js";
import { freshIp, json, useApi } from "../testing/harness.js";

describe("normalizeIp", () => {
  it("keeps IPv4 and strips the IPv4-mapped prefix", () => {
    expect(normalizeIp("203.0.113.5")).toBe("203.0.113.5");
    expect(normalizeIp("::ffff:203.0.113.5")).toBe("203.0.113.5");
    expect(normalizeIp("::FFFF:203.0.113.5")).toBe("203.0.113.5");
  });
  it("buckets IPv6 by its /64", () => {
    expect(normalizeIp("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
    expect(normalizeIp("2001:db8:1:2:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
    expect(normalizeIp("2001:0DB8::1")).toBe("2001:db8:0:0::/64");
    expect(normalizeIp("::1")).toBe("0:0:0:0::/64");
    expect(normalizeIp("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  });
  it("never yields a shared empty bucket", () => {
    for (const bad of ["", "  ", "unknown", "999.1.1.1", "1.2.3", "2001:db8:::1", "g::1", undefined]) {
      expect(normalizeIp(bad)).toBeNull();
    }
  });
});

describe("client ip on routes", () => {
  describe("TRUST_PROXY=true", () => {
    const api = useApi();
    it("uses the right-most x-forwarded-for entry (the one the proxy appended)", async () => {
      const ip = freshIp();
      await api.call("POST", "/v1/auth/code", { json: { contact: "a@example.com" }, ip: `6.6.6.6, ${ip}` });
      const rows = await api.t.owner<{ bucket: string }[]>`select bucket from rate_events where bucket like 'code:ip:%'`;
      expect(rows.map((r) => r.bucket)).toEqual([`code:ip:${ip}`]);
    });
    it("a missing or empty ip is 400 VALIDATION", async () => {
      for (const ip of [null, "", "   "]) {
        const res = await api.call("POST", "/v1/auth/code", { json: { contact: "a@example.com" }, ip });
        expect(res.status).toBe(400);
        expect((await json(res))["error"]).toMatchObject({ code: "VALIDATION" });
      }
      expect((await api.t.owner`select 1 from rate_events`).length).toBe(0);
    });
  });

  describe("TRUST_PROXY=false", () => {
    const warnings: string[] = [];
    const api = useApi({ TRUST_PROXY: "false" }, { log: (m) => warnings.push(m) });
    it("ignores x-forwarded-for and uses the socket address", async () => {
      const res = await api.composed.app.request(
        "/v1/auth/code",
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "1.2.3.4" },
          body: JSON.stringify({ contact: "a@example.com" }),
        },
        { incoming: { socket: { remoteAddress: "::ffff:198.51.100.77" } } },
      );
      expect(res.status).toBe(200);
      const rows = await api.t.owner<{ bucket: string }[]>`select bucket from rate_events where bucket like 'code:ip:%'`;
      expect(rows.map((r) => r.bucket)).toEqual(["code:ip:198.51.100.77"]);
    });
    it("warns once that x-forwarded-for is being ignored", async () => {
      for (let i = 0; i < 3; i++) await api.call("POST", "/v1/auth/code", { json: { contact: "a@example.com" }, ip: "1.2.3.4" });
      expect(warnings.filter((m) => /x-forwarded-for/i.test(m))).toHaveLength(1);
    });
    it("without a socket address the request is 400 (a spoofed header is not a fallback)", async () => {
      const res = await api.call("POST", "/v1/auth/code", { json: { contact: "a@example.com" }, ip: "1.2.3.4" });
      expect(res.status).toBe(400);
    });
  });
});
