import { FixedClock } from "@settle/fakes";
import type { UnitOfWork } from "@settle/ports";
import postgres from "postgres";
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

  it("readyz does not require the payouts heartbeat (worker health only)", async () => {
    await beat("outbox", 1_000);
    await beat("payouts", 3_600_000);
    const res = await api.call("GET", "/v1/readyz");
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ ok: true });
  });

  it("readyz ignores a stale poll heartbeat (a chain RPC outage must not pull the API out of rotation)", async () => {
    await beat("outbox", 1_000);
    await beat("poll", 121_000);
    const res = await api.call("GET", "/v1/readyz");
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ ok: true });
  });

  it("readyz is 503 naming the outbox when its heartbeat is old", async () => {
    await beat("outbox", 121_000);
    await beat("poll", 1_000);
    const res = await api.call("GET", "/v1/readyz");
    expect(res.status).toBe(503);
    expect(await json(res)).toEqual({ ok: false, stale: ["outbox"] });
  });

  it("a missing outbox heartbeat counts as stale", async () => {
    await beat("poll", 1_000);
    const res = await api.call("GET", "/v1/readyz");
    expect(res.status).toBe(503);
    expect(await json(res)).toEqual({ ok: false, stale: ["outbox"] });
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

describe("readyz under a database stall", () => {
  it("cancels the stalled query in Postgres, answers 503 promptly and releases the connection", async () => {
    await beat("outbox", 1_000);
    await beat("poll", 1_000);
    const services = api.composed.services;
    services.readyTimeoutMs = 300;
    // A real slow query: an exclusive lock on worker_heartbeats makes the probe's read wait.
    const o = postgres(api.t.ownerUrl, { max: 2, onnotice: () => {} });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let acquired!: () => void;
    const gotLock = new Promise<void>((r) => (acquired = r));
    const locked = o.begin(async (tx) => {
      await tx`lock table worker_heartbeats in access exclusive mode`;
      acquired();
      await held;
    });
    try {
      await gotLock;
      const started = Date.now();
      const res = await api.call("GET", "/v1/readyz");
      expect(res.status).toBe(503);
      expect(Date.now() - started).toBeLessThan(2_500);
      // Postgres itself gave up: no app session is left waiting on the lock.
      const waiting = await o`select count(*)::int as n from pg_stat_activity where state <> 'idle' and wait_event_type = 'Lock' and query like '%worker_heartbeats%'`;
      expect(waiting[0]?.n).toBe(0);
    } finally {
      release();
      await locked;
      delete services.readyTimeoutMs;
      await o.end();
    }
    // The pooled connection is free again: the next probe and a plain query succeed promptly.
    const t0 = Date.now();
    expect((await api.call("GET", "/v1/readyz")).status).toBe(200);
    await api.t.db.$client`select 1`;
    expect(Date.now() - t0).toBeLessThan(1_000);
  });
});
