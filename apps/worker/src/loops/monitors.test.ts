import { newId } from "@settle/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { useWorker } from "../testing/harness.js";
import { seedConfig } from "../testing/payouts.js";
import { createWorker } from "../worker.js";
import { createMonitors } from "./monitors.js";

const h = useWorker();
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quiet = { outboxIntervalMs: 3_600_000, pollIntervalMs: 3_600_000, payoutPollIntervalMs: 3_600_000, kycPollIntervalMs: 3_600_000, sanctionsIntervalMs: 3_600_000, retentionIntervalMs: 3_600_000 };
const spikes = () => h.logs.filter((l) => l.event === "kyc.bvn_not_found_spike");
const beats = async () => (await h.t.owner<{ name: string }[]>`select name from worker_heartbeats where name = 'monitors'`).length;

async function seedBvn(status: "not_found" | "matched", count: number): Promise<void> {
  const at = h.deps().clock.now();
  for (let i = 0; i < count; i++) {
    const number = String(23_000_000_000 + Math.floor(Math.random() * 1e9));
    await h.deps().uow.run((r) =>
      r.compliance.insertCheck({ id: newId(), userId: ADA, purpose: "tier2", kind: "bvn", number, providerRef: null, status, createdAt: at, decidedAt: at, pairCheckId: null, confirmVerdict: null }),
    );
  }
}

beforeEach(async () => {
  h.logs.length = 0;
  await seedConfig(h);
  await h.t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada') on conflict do nothing`;
});

describe("monitors loop", () => {
  it("a pass alerts on a spike, then stays quiet for the hour", async () => {
    await seedBvn("not_found", 5);
    await seedBvn("matched", 3);
    const pass = createMonitors(h.deps());
    expect(await pass()).toBe(true);
    expect(spikes()).toHaveLength(1);
    expect(spikes()[0]).toMatchObject({ notFound: 5, answered: 8 });
    expect(await pass()).toBe(true);
    expect(spikes()).toHaveLength(1);
  });

  it("the worker runs the monitors at start-up and beats", async () => {
    await seedBvn("not_found", 6);
    const worker = createWorker(h.deps({ ...quiet, monitorsIntervalMs: 3_600_000 }));
    try {
      const end = Date.now() + 5000;
      while ((await beats()) === 0 && Date.now() < end) await sleep(20);
    } finally {
      await worker.stop();
    }
    expect(await beats()).toBe(1);
    expect(spikes()).toHaveLength(1);
  });
});
