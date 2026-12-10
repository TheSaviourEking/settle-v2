import { newId } from "@settle/contracts";
import { FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { Logger } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { BVN_SPIKE, checkBvnSpike } from "./bvnSpike.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const NOW = new Date("2026-12-08T10:00:00Z");

let clock: FixedClock;
let errors: Array<[string, Record<string, unknown> | undefined]>;
const log: Logger = { info: () => {}, warn: () => {}, error: (e, f) => void errors.push([e, f]), child: () => log };
const deps = () => ({ uow: t.uow, clock, log });

beforeEach(async () => {
  clock = new FixedClock(NOW);
  errors = [];
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada')`;
});

let n = 0;
async function seed(status: "not_found" | "matched" | "pending", count: number, at: Date = new Date(NOW.getTime() - 60_000)): Promise<void> {
  for (let i = 0; i < count; i++) {
    const number = String(22_000_000_000 + n++);
    await t.uow.run((r) =>
      r.compliance.insertCheck({ id: newId(), userId: ADA, purpose: "tier2", kind: "bvn", number, providerRef: null, status, createdAt: at, decidedAt: status === "pending" ? null : at, pairCheckId: null, confirmVerdict: null }),
    );
  }
}

describe("checkBvnSpike", () => {
  it("has the documented thresholds", () => {
    expect(BVN_SPIKE).toEqual({ windowMs: 3_600_000, minNotFound: 5, minShare: 0.5 });
  });

  it("five not_found of eight answered in the hour alerts", async () => {
    await seed("not_found", 5);
    await seed("matched", 3);
    await seed("pending", 4);
    expect(await checkBvnSpike(deps(), null)).toEqual(NOW);
    expect(errors).toEqual([["kyc.bvn_not_found_spike", { notFound: 5, answered: 8 }]]);
  });

  it("five not_found of twelve answered does not alert", async () => {
    await seed("not_found", 5);
    await seed("matched", 7);
    expect(await checkBvnSpike(deps(), null)).toBeNull();
    expect(errors).toEqual([]);
  });

  it("four not_found of four does not alert", async () => {
    await seed("not_found", 4);
    expect(await checkBvnSpike(deps(), null)).toBeNull();
    expect(errors).toEqual([]);
  });

  it("checks older than the window are not counted", async () => {
    await seed("not_found", 6, new Date(NOW.getTime() - BVN_SPIKE.windowMs - 1_000));
    expect(await checkBvnSpike(deps(), null)).toBeNull();
    expect(errors).toEqual([]);
  });

  it("a second spike within the hour does not alert again", async () => {
    await seed("not_found", 6);
    const first = await checkBvnSpike(deps(), null);
    expect(first).toEqual(NOW);
    clock.advance(30 * 60_000);
    await seed("not_found", 1, clock.now());
    expect(await checkBvnSpike(deps(), first)).toEqual(first);
    expect(errors).toHaveLength(1);
    clock.advance(30 * 60_000);
    await seed("not_found", 5, clock.now());
    const third = await checkBvnSpike(deps(), first);
    expect(third).toEqual(clock.now());
    expect(errors).toHaveLength(2);
  });
});
