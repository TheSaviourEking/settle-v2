import { createLogger } from "@settle/observability";
import { describe, expect, it } from "vitest";
import { freshIp, useApi } from "../testing/harness.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("request id and access log", () => {
  const lines: string[] = [];
  const api = useApi({}, { logger: createLogger({ service: "api", env: "ci", sink: (l) => void lines.push(l) }) });
  const lastRaw = (): string => lines.at(-1) ?? "";
  const last = (): Record<string, unknown> => JSON.parse(lastRaw()) as Record<string, unknown>;

  it("access log carries no query string or body", async () => {
    const res = await api.call("POST", "/v1/auth/code?secret=QSECRET&utm=1", { json: { contact: "body-leak@example.com" }, ip: freshIp() });
    const raw = lastRaw();
    expect(raw).not.toContain("QSECRET");
    expect(raw).not.toContain("utm");
    expect(raw).not.toContain("body-leak");
    expect(last()).toMatchObject({ event: "http.request", method: "POST", route: "/v1/auth/code", status: res.status });
    expect(typeof last()["ms"]).toBe("number");
  });

  it("logs the route pattern, not the raw path", async () => {
    await api.call("GET", "/v1/public/someone-private/links/abc123", { ip: freshIp() });
    const raw = lastRaw();
    expect(raw).not.toContain("someone-private");
    expect(raw).not.toContain("abc123");
    expect(last()["route"]).toMatch(/:/);
  });

  it("echoes an incoming UUID request id and replaces anything else with a uuidv7", async () => {
    const id = "0b3f6a52-1c4e-4f3a-9a77-5f0e2d9b1c10";
    const kept = await api.call("GET", "/v1/public/x/links/y", { headers: { "x-request-id": id }, ip: freshIp() });
    expect(kept.headers.get("x-request-id")).toBe(id);
    expect(last()["requestId"]).toBe(id);
    const swapped = await api.call("GET", "/v1/public/x/links/y", { headers: { "x-request-id": "not-a-uuid-forged" }, ip: freshIp() });
    const got = swapped.headers.get("x-request-id") ?? "";
    expect(got).toMatch(UUID);
    expect(got[14]).toBe("7");
  });

  it("an unmatched path is logged as unmatched", async () => {
    const res = await api.call("GET", "/nope/zzz", { ip: freshIp() });
    expect(res.status).toBe(404);
    expect(last()["route"]).toBe("unmatched");
  });

  it("skips the orchestrator probes (still echoing a request id) but logs other requests", async () => {
    lines.length = 0;
    const res = await api.call("GET", "/v1/healthz");
    expect(res.headers.get("x-request-id")).toBeTruthy();
    await api.call("GET", "/v1/readyz");
    expect(lines.filter((l) => l.includes("http.request"))).toEqual([]);
    await api.call("GET", "/v1/public/nobody", { ip: freshIp() });
    expect(lines.filter((l) => l.includes("http.request")).length).toBe(1);
  });
});
