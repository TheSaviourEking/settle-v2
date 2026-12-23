import { FixedClock } from "@settle/fakes";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createHealthTracker, startHealthServer } from "./health.js";

describe("worker health", () => {
  it("worker healthz reports poll stale once its heartbeat is older than 120 s", async () => {
    const clock = new FixedClock(new Date("2026-01-01T00:00:00Z"));
    const tracker = createHealthTracker(clock, { outbox: 120_000, poll: 120_000, payouts: 3_600_000, transfers: 3_600_000, kyc: 3_600_000, sanctions: 3 * 3_600_000 + 180_000, monitors: 3_600_000, recon: 3_600_000, statements: 3_600_000 });
    const server = await startHealthServer(tracker, 0, "127.0.0.1");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      clock.advance(120_000);
      tracker.tick("outbox");
      expect((await fetch(`${url}/healthz`)).status).toBe(200);
      clock.advance(1_000);
      tracker.tick("outbox");
      const res = await fetch(`${url}/healthz`);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, stale: ["poll"] });
    } finally {
      server.close();
    }
  });

  it("turns 503 when the poll loop stalls past 3x its interval, and recovers on a tick", async () => {
    const clock = new FixedClock(new Date("2026-01-01T00:00:00Z"));
    const tracker = createHealthTracker(clock, { outbox: 3_000, poll: 45_000, payouts: 3_600_000, transfers: 3_600_000, kyc: 3_600_000, sanctions: 3 * 3_600_000 + 180_000, monitors: 3_600_000, recon: 3_600_000, statements: 3_600_000 });
    const server = await startHealthServer(tracker, 0, "127.0.0.1");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect((await fetch(`${url}/healthz`)).status).toBe(200);

      // The outbox keeps ticking every second; the poll loop is stuck.
      for (let i = 0; i < 46; i++) {
        clock.advance(1_000);
        tracker.tick("outbox");
      }
      const res = await fetch(`${url}/healthz`);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, stale: ["poll"] });

      tracker.tick("poll");
      expect((await fetch(`${url}/healthz`)).status).toBe(200);
      expect((await fetch(`${url}/other`)).status).toBe(404);
    } finally {
      server.close();
    }
  });

  it("worker health includes payouts: a stalled payout poll turns /healthz 503", async () => {
    const clock = new FixedClock(new Date("2026-01-01T00:00:00Z"));
    const tracker = createHealthTracker(clock, { outbox: 3_000, poll: 45_000, payouts: 45_000, transfers: 3_600_000, kyc: 3_600_000, sanctions: 3 * 3_600_000 + 180_000, monitors: 3_600_000, recon: 3_600_000, statements: 3_600_000 });
    clock.advance(46_000);
    tracker.tick("outbox");
    tracker.tick("poll");
    expect(tracker.status()).toEqual({ ok: false, stale: ["payouts"] });
    tracker.tick("payouts");
    expect(tracker.status()).toEqual({ ok: true, stale: [] });
  });

  it("worker health includes transfers: a stalled transfer poll turns /healthz 503", () => {
    const clock = new FixedClock(new Date("2026-01-01T00:00:00Z"));
    const tracker = createHealthTracker(clock, { outbox: 60_000, poll: 60_000, payouts: 60_000, transfers: 45_000, kyc: 3_600_000, sanctions: 3 * 3_600_000 + 180_000, monitors: 3_600_000, recon: 3_600_000, statements: 3_600_000 });
    clock.advance(46_000);
    expect(tracker.status()).toEqual({ ok: false, stale: ["transfers"] });
    tracker.tick("transfers");
    expect(tracker.status()).toEqual({ ok: true, stale: [] });
  });

  it("a stale sanctions loop turns worker health red", () => {
    const clock = new FixedClock(new Date("2026-01-01T00:00:00Z"));
    const limit = 3 * 3_600_000 + 180_000;
    const tracker = createHealthTracker(clock, { outbox: 60_000, poll: 60_000, payouts: 60_000, transfers: 60_000, kyc: 60_000, sanctions: limit, monitors: 10 * limit, recon: 10 * limit, statements: 10 * limit });
    for (let at = 0; at < limit; at += 30_000) {
      clock.advance(30_000);
      for (const loop of ["outbox", "poll", "payouts", "transfers", "kyc"] as const) tracker.tick(loop);
    }
    expect(tracker.status()).toEqual({ ok: true, stale: [] });
    clock.advance(1_000);
    for (const loop of ["outbox", "poll", "payouts", "transfers", "kyc"] as const) tracker.tick(loop);
    expect(tracker.status()).toEqual({ ok: false, stale: ["sanctions"] });
    tracker.tick("sanctions");
    expect(tracker.status()).toEqual({ ok: true, stale: [] });
  });
});
