import { createFakeSanctionsSource } from "@settle/fakes";
import type { SanctionsListSource } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { useWorker } from "../testing/harness.js";
import { seedConfig } from "../testing/payouts.js";
import { createWorker } from "../worker.js";
import { createSanctionsRefresh, SANCTIONS_PASS_TIMEOUT_MS } from "./sanctions.js";

const h = useWorker();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => Promise<boolean> | boolean, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(20);
  }
};
const beats = async () => (await h.t.owner<{ name: string }[]>`select name from worker_heartbeats where name = 'sanctions'`).length;
/** Every other loop waits an hour between passes, so only the sanctions loop is exercised. */
const quiet = { outboxIntervalMs: 3_600_000, pollIntervalMs: 3_600_000, payoutPollIntervalMs: 3_600_000, kycPollIntervalMs: 3_600_000, retentionIntervalMs: 3_600_000 };

beforeEach(async () => {
  h.logs.length = 0;
  await seedConfig(h);
  // The fake store outlives each test; the list tables do not.
  await createFakeSanctionsSource({ db: h.t.db }).reset();
});

describe("sanctions loop", () => {
  it("a pass refreshes the list through the worker's source", async () => {
    const ac = new AbortController();
    expect(SANCTIONS_PASS_TIMEOUT_MS).toBe(180_000);
    expect(await createSanctionsRefresh(h.deps(), ac.signal)()).toBe(true);
    const [n] = await h.t.owner<{ n: number }[]>`select count(*)::int as n from sanctioned_addresses`;
    expect(n?.n).toBe(1000);
    await createFakeSanctionsSource({ db: h.t.db }).failNext("unknown");
    expect(await createSanctionsRefresh(h.deps(), ac.signal)()).toBe(false);
  });

  it("the sanctions loop beats only on a clean pass", async () => {
    let calls = 0;
    const base = h.deps().sanctionsSource;
    const failing: SanctionsListSource = { manifest: base.manifest, fetchList: async () => (calls++, { kind: "unknown", evidence: "timeout" }) };
    const down = createWorker(h.deps({ ...quiet, sanctionsSource: failing, sanctionsIntervalMs: 10 }));
    try {
      await until(() => calls >= 3);
    } finally {
      await down.stop();
    }
    expect(await beats()).toBe(0);
    expect(h.logs.some((l) => l.event === "sanctions.fetch_unavailable")).toBe(true);

    const up = createWorker(h.deps({ ...quiet, sanctionsIntervalMs: 10 }));
    try {
      await until(async () => (await beats()) === 1);
    } finally {
      await up.stop();
    }
    // The first pass ran at start-up, without waiting an interval.
    const [n] = await h.t.owner<{ n: number }[]>`select count(*)::int as n from sanctioned_addresses`;
    expect(n?.n).toBe(1000);
  });

  it("stopping during a slow sanctions fetch returns at once", async () => {
    let seen: AbortSignal | undefined;
    let called: () => void = () => {};
    const inFetch = new Promise<void>((r) => (called = r));
    const slow: SanctionsListSource = {
      manifest: { provider: "slow" },
      fetchList: ({ signal }) =>
        new Promise((resolve) => {
          seen = signal;
          called();
          signal?.addEventListener("abort", () => resolve({ kind: "unknown", evidence: "aborted" }));
        }),
    };
    const worker = createWorker(h.deps({ ...quiet, sanctionsSource: slow }));
    await inFetch;
    const at = Date.now();
    await worker.stop();
    expect(Date.now() - at).toBeLessThan(1_000);
    expect(seen?.aborted).toBe(true);
    expect(await beats()).toBe(0);
    expect(h.logs.filter((l) => l.event === "sanctions.fetch_unavailable" || l.event === "sanctions.refresh")).toEqual([]);
  });
});
