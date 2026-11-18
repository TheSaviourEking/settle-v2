import { FixedClock } from "@settle/fakes";
import type { UnitOfWork } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { json, useApi } from "../testing/harness.js";

const clock = new FixedClock(new Date("2026-06-01T12:00:00Z"));
const api = useApi({}, { clock });
const ago = (ms: number) => new Date(clock.now().getTime() - ms).toISOString();
const beat = (name: string, ms: number) => api.t.owner`insert into worker_heartbeats (name, at) values (${name}, ${ago(ms)})`;

describe("health endpoints", () => {
  it("healthz is 200 {ok:true} with no database call, and is never rate-limited", async () => {
    const services = api.composed.services;
    const real = services.uow;
    services.uow = { run: () => Promise.reject(new Error("healthz must not touch the db")) } as UnitOfWork;
    try {
      for (let i = 0; i < 200; i++) {
        const res = await api.call("GET", "/v1/healthz");
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });
      }
    } finally {
      services.uow = real;
    }
    expect((await api.t.owner`select count(*)::int as n from rate_events`)[0]?.n).toBe(0);
  });

  it("readyz is 200 when the db answers and outbox and poll are fresh", async () => {
    await beat("outbox", 5_000);
    await beat("poll", 119_000);
    const res = await api.call("GET", "/v1/readyz");
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ ok: true });
    for (const h of ["server", "x-powered-by"]) expect(res.headers.get(h)).toBeNull();
  });

  it("readyz is 503 naming the stale loop when the poll heartbeat is old", async () => {
    await beat("outbox", 1_000);
    await beat("poll", 121_000);
    const res = await api.call("GET", "/v1/readyz");
    expect(res.status).toBe(503);
    expect(await json(res)).toEqual({ ok: false, stale: ["poll"] });
  });

  it("a missing heartbeat counts as stale", async () => {
    await beat("outbox", 1_000);
    const res = await api.call("GET", "/v1/readyz");
    expect(res.status).toBe(503);
    expect(await json(res)).toEqual({ ok: false, stale: ["poll"] });
  });

  it("readyz is 503 when the db hangs (bounded by the readiness timeout)", async () => {
    const services = api.composed.services;
    const real = services.uow;
    services.uow = { run: () => new Promise(() => {}) } as UnitOfWork;
    services.readyTimeoutMs = 50;
    try {
      const started = Date.now();
      const res = await api.call("GET", "/v1/readyz");
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, stale: ["db"] });
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      services.uow = real;
      delete services.readyTimeoutMs;
    }
  });
});
