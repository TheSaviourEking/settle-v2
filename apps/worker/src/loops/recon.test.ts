import { newId, unknown } from "@settle/contracts";
import { createFakeChain, FixedClock, type FakeChain } from "@settle/fakes";
import type { ChainObserver } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { useWorker } from "../testing/harness.js";
import { seedConfig } from "../testing/payouts.js";
import { createWorker } from "../worker.js";
import { createReconTick, runSlot } from "./recon.js";

const h = useWorker();
const ADMIN = "0192f0a0-0000-7000-8000-0000000000a1";
/** A slot boundary: 11:00 in Lagos. */
const T0 = new Date("2026-12-10T10:00:00Z");
const MIN = 60_000;

let chain: FakeChain;
let clock: FixedClock;
const runs = () =>
  h.t.owner<{ id: string; status: string; trigger: string; requested_by: string | null }[]>`
    select id, status, trigger, requested_by from recon_runs order by started_at nulls last, id`;
const degraded = () => h.logs.filter((l) => l.event === "recon.run_degraded");
const headless: Partial<ChainObserver> = { head: async () => unknown("rpc down") };

beforeEach(async () => {
  h.logs.length = 0;
  await seedConfig(h);
  chain = createFakeChain();
  await chain.setHead(1_000n);
  clock = new FixedClock(T0);
});

describe("runSlot", () => {
  it("runSlot rounds to the next quarter hour in Lagos", () => {
    expect(runSlot(new Date("2026-12-10T10:07:12Z"))).toEqual(new Date("2026-12-10T10:15:00Z"));
    expect(runSlot(new Date("2026-12-10T10:15:00Z"))).toEqual(new Date("2026-12-10T10:30:00Z"));
    expect(runSlot(new Date("2026-12-10T22:59:59Z"))).toEqual(new Date("2026-12-10T23:00:00Z"));
    // An hourly slot: 11:07 in Lagos runs next at 12:00 Lagos, 11:00 UTC.
    expect(runSlot(new Date("2026-12-10T10:07:00Z"), 60)).toEqual(new Date("2026-12-10T11:00:00Z"));
    // A two-hour slot follows Lagos hours (UTC+1), not UTC ones: 11:07 Lagos runs at 12:00 Lagos.
    expect(runSlot(new Date("2026-12-10T10:07:00Z"), 120)).toEqual(new Date("2026-12-10T11:00:00Z"));
  });
});

describe("recon loop", () => {
  it("the loop starts a requested run on its next tick with the requested id and trigger manual", async () => {
    const id = newId();
    await h.deps().uow.run((r) => r.recon.requestRun({ id, requestedBy: ADMIN, at: T0 }));
    const tick = createReconTick(h.deps({ clock, observer: chain }));
    expect(await tick()).toBe(true);
    expect(await runs()).toEqual([{ id, status: "completed", trigger: "manual", requested_by: ADMIN }]);
  });

  it("a tick runs once per quarter-hour slot", async () => {
    const tick = createReconTick(h.deps({ clock, observer: chain }));
    await tick();
    clock.advance(5 * MIN);
    await tick();
    expect(await runs()).toMatchObject([{ status: "completed", trigger: "scheduled", requested_by: null }]);
    clock.advance(10 * MIN); // 10:15
    await tick();
    expect(await runs()).toHaveLength(2);
  });

  it("a slot is skipped when a run finished less than 10 minutes before it", async () => {
    const tick = createReconTick(h.deps({ clock, observer: chain }));
    await tick(); // 10:00, scheduled
    clock.advance(9 * MIN);
    const id = newId();
    await h.deps().uow.run((r) => r.recon.requestRun({ id, requestedBy: ADMIN, at: clock.now() }));
    await tick(); // 10:09, manual
    clock.advance(6 * MIN); // 10:15: the manual run finished 6 minutes before the slot
    expect(await tick()).toBe(true);
    expect(await runs()).toHaveLength(2);
    clock.advance(15 * MIN); // 10:30
    await tick();
    expect(await runs()).toHaveLength(3);
  });

  it("two partial runs in a row raise recon.run_degraded", async () => {
    const tick = createReconTick(h.deps({ clock, observer: { ...chainMethods(chain), ...headless } }));
    await tick();
    expect((await runs()).map((r) => r.status)).toEqual(["partial"]);
    expect(degraded()).toEqual([]);
    clock.advance(15 * MIN);
    await tick();
    expect((await runs()).map((r) => r.status)).toEqual(["partial", "partial"]);
    expect(degraded()).toHaveLength(1);
  });

  it("a scheduled run that took 6 minutes does not skip the next slot", async () => {
    // The run reads the chain head six minutes after it started.
    const slow: ChainObserver = { ...chainMethods(chain), head: async (c) => (clock.advance(6 * MIN), chain.head(c)) };
    const tick = createReconTick(h.deps({ clock, observer: slow }));
    await tick(); // 10:00 to 10:06
    clock.advance(9 * MIN); // 10:15
    await tick();
    expect((await runs()).map((r) => r.trigger)).toEqual(["scheduled", "scheduled"]);
  });

  it("stopped runs are left out of the degraded count", async () => {
    const tick = createReconTick(h.deps({ clock, observer: { ...chainMethods(chain), ...headless } }));
    await tick(); // 10:00, partial
    const stopped = newId();
    clock.advance(4 * MIN);
    await h.deps().uow.run(async (r) => {
      await r.recon.startRun({ id: stopped, label: "REC-stop", trigger: "scheduled", requestedBy: null, startedAt: clock.now(), staleBefore: T0 });
      await r.recon.finishRun(stopped, { status: "failed", finishedAt: clock.now(), blockNumber: null, walletsChecked: 0, walletsUnchecked: 0, found: 0, opened: 0, errorCode: "stopped", ledgerTotal: null, chainTotal: null });
    });
    expect(degraded()).toEqual([]);
    clock.advance(11 * MIN); // 10:15, partial: with the 10:00 one, two in a row
    await tick();
    expect(degraded()).toHaveLength(1);
  });

  it("a stopped run then one partial run is not degraded", async () => {
    const stopped = newId();
    await h.deps().uow.run(async (r) => {
      await r.recon.startRun({ id: stopped, label: "REC-stop", trigger: "scheduled", requestedBy: null, startedAt: new Date(T0.getTime() - 20 * MIN), staleBefore: T0 });
      await r.recon.finishRun(stopped, { status: "failed", finishedAt: new Date(T0.getTime() - 19 * MIN), blockNumber: null, walletsChecked: 0, walletsUnchecked: 0, found: 0, opened: 0, errorCode: "stopped", ledgerTotal: null, chainTotal: null });
    });
    await createReconTick(h.deps({ clock, observer: { ...chainMethods(chain), ...headless } }))();
    expect(degraded()).toEqual([]);
  });

  it("warns once at start when the fee wallet's chain is not reconciled", () => {
    createReconTick(h.deps({ clock, observer: chain, chains: ["ethereum"] }));
    expect(h.logs.filter((l) => l.event === "recon.fee_wallet_unread")).toHaveLength(1);
    createReconTick(h.deps({ clock, observer: chain }));
    expect(h.logs.filter((l) => l.event === "recon.fee_wallet_unread")).toHaveLength(1);
  });

  it("an idle tick and a busy one beat too", async () => {
    const tick = createReconTick(h.deps({ clock, observer: chain }));
    await tick();
    clock.advance(MIN);
    expect(await tick()).toBe(true); // idle: this slot already ran
    const other = newId();
    await h.deps().uow.run((r) => r.recon.startRun({ id: other, label: "REC-x", trigger: "scheduled", requestedBy: null, startedAt: clock.now(), staleBefore: T0 }));
    clock.advance(15 * MIN);
    expect(await tick()).toBe(true); // busy: another worker's run is still going
    expect(await runs()).toHaveLength(2);
  });
});

describe("recon health", () => {
  it("recon turns stale after three slots plus the run deadline without a beat", async () => {
    const worker = createWorker(h.deps({ clock, reconTickMs: 3_600_000, outboxIntervalMs: 3_600_000, pollIntervalMs: 3_600_000, payoutPollIntervalMs: 3_600_000, kycPollIntervalMs: 3_600_000, sanctionsIntervalMs: 3_600_000, monitorsIntervalMs: 3_600_000, retentionIntervalMs: 3_600_000 }));
    await worker.stop();
    clock.advance(3 * 15 * MIN + 600_000);
    expect(worker.health.status().stale).not.toContain("recon");
    clock.advance(1);
    expect(worker.health.status().stale).toContain("recon");
  });
});

/** The fake chain's methods as a plain object (spreading the class instance would drop them). */
function chainMethods(c: FakeChain): ChainObserver {
  return {
    head: (x) => c.head(x),
    txReceipt: (x, t) => c.txReceipt(x, t),
    transfersInTx: (x, t) => c.transfersInTx(x, t),
    transfersTo: (x, a, f) => c.transfersTo(x, a, f),
    tokenBalances: (x, a, b) => c.tokenBalances(x, a, b),
  };
}
