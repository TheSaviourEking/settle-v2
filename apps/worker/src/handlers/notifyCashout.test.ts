import { newId } from "@settle/contracts";
import { FixedClock } from "@settle/fakes";
import type { OutboxMessage } from "@settle/persistence";
import { beforeEach, describe, expect, it } from "vitest";
import { useWorker } from "../testing/harness.js";
import { seedConfig, seedPayout } from "../testing/payouts.js";
import { notifyCashout } from "./notifyCashout.js";

const h = useWorker();
let clock: FixedClock;

beforeEach(async () => {
  clock = new FixedClock(new Date());
  await seedConfig(h);
});

const msg = (payload: unknown): OutboxMessage => ({ id: newId(), topic: "notify.cashout", key: "k", payload, attempts: 0 });
const sentTo = async (to: string) => (await h.notifier.sent()).filter((m) => m.to === to);

describe("notify.cashout", () => {
  it("a notice that is no longer true is not sent: done after a reversal, slow after landing", async () => {
    const p = await seedPayout(h, clock, { amount: "50.00" });
    h.logs.length = 0;
    await h.t.owner`update payouts set state = 'needs_review' where id = ${p.payoutId}`;
    expect(await notifyCashout(h.deps(), msg({ payoutId: p.payoutId, kind: "done" }))).toEqual({ do: "complete" });
    await h.t.owner`update payouts set state = 'completed', completed_at = now() where id = ${p.payoutId}`;
    expect(await notifyCashout(h.deps(), msg({ payoutId: p.payoutId, kind: "slow" }))).toEqual({ do: "complete" });
    expect(await sentTo(p.email)).toEqual([]);
    expect(h.logs.filter((l) => l.event === "outbox.notify_skipped").map((l) => l["reason"])).toEqual(["moved_on", "moved_on"]);
  });

  it("cash-out mail is email only: a person with only a phone gets no SMS", async () => {
    const p = await seedPayout(h, clock, { amount: "50.00" });
    await h.t.owner`delete from contacts where user_id = ${p.userId}`;
    await h.deps().uow.run((r) => r.accounts.insertContact({ userId: p.userId, contact: { kind: "phone", value: "+2348030000000" } }));
    expect(await notifyCashout(h.deps(), msg({ payoutId: p.payoutId, kind: "slow" }))).toEqual({ do: "complete" });
    expect(await sentTo("+2348030000000")).toEqual([]);
  });

  it("a malformed payload is dead-lettered at once; an unknown outcome or an unavailable sender is retried", async () => {
    expect(await notifyCashout(h.deps(), msg({ payoutId: "x", kind: "party" }))).toMatchObject({ do: "fail", maxAttempts: 1 });
    const p = await seedPayout(h, clock, { amount: "50.00" });
    const unsure = h.deps({ notifier: { send: async () => ({ kind: "unknown", evidence: "timeout" }) } });
    expect(await notifyCashout(unsure, msg({ payoutId: p.payoutId, kind: "slow" }))).toMatchObject({ do: "fail", maxAttempts: 5 });
    const down = h.deps({ notifier: { send: async () => ({ kind: "rejected", code: "PROVIDER_UNAVAILABLE", message: "x" }) } });
    expect(await notifyCashout(down, msg({ payoutId: p.payoutId, kind: "slow" }))).toMatchObject({ do: "fail", maxAttempts: 5 });
  });
});
