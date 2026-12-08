import { newId, renderNotification } from "@settle/contracts";
import { FixedClock } from "@settle/fakes";
import type { OutboxMessage } from "@settle/persistence";
import { beforeEach, describe, expect, it } from "vitest";
import { runOutboxOnce } from "../loops/outbox.js";
import { EMAIL, enqueue, outboxRows, seedUser, useWorker } from "../testing/harness.js";
import { seedConfig, seedPayout } from "../testing/payouts.js";
import { notifyCompliance } from "./notifyCompliance.js";

const h = useWorker();
const NOW = new Date("2026-12-08T13:14:00Z");
const msg = (payload: unknown): OutboxMessage => ({ id: newId(), topic: "notify.compliance", key: "k", payload, attempts: 0 });
/** The fake notifier's outbox outlives each test: only what was sent after `mark()` counts. */
let seen = 0;
const mark = async (): Promise<void> => {
  seen = (await h.notifier.sent()).length;
};
const sentOf = async (template: string) => (await h.notifier.sent()).slice(seen).filter((m) => m.template === template);

describe("notify.compliance", () => {
  beforeEach(mark);
  it("identity_verified emails the new limit, the ID's name and the time, and no next tier while Tier 3 is off", async () => {
    await seedConfig(h);
    const userId = await seedUser(h);
    await h.deps().uow.run((r) => r.accounts.insertContact({ userId, contact: { kind: "phone", value: "+2348030000000" } }));
    const checkId = newId();
    const payload = { template: "identity_verified", userId, checkId, kind: "bvn", tier: 2, verifiedAt: NOW.toISOString() };
    expect(await notifyCompliance(h.deps({ clock: new FixedClock(NOW) }), msg(payload))).toEqual({ do: "complete" });
    const sent = await sentOf("identity_verified");
    expect(sent.map((m) => [m.channel, m.to])).toEqual([["email", EMAIL]]);
    expect(sent[0]?.data).toEqual({ tier: "2", dailyUsd: "2,000", nextDailyUsd: "", idName: "BVN", verifiedAt: NOW.toISOString(), url: "http://localhost:3000" });
    const r = renderNotification("identity_verified", sent[0]?.data ?? {});
    expect(r.subject).toBe("You're verified. Your limit is now $2,000 a day");
    expect(r.text).toContain("Your BVN matched");
    expect(r.text).toContain("14:14 on 8 Dec 2026, Lagos time");
  });

  it("identity_verified names the next tier's limit when Tier 3 is on", async () => {
    await seedConfig(h, { tier3Enabled: true });
    const userId = await seedUser(h);
    await notifyCompliance(h.deps(), msg({ template: "identity_verified", userId, checkId: newId(), kind: "nin", tier: 2, verifiedAt: NOW.toISOString() }));
    const [m] = await sentOf("identity_verified");
    expect(m?.data).toMatchObject({ idName: "NIN", dailyUsd: "2,000", nextDailyUsd: "10,000" });
  });

  it("verification_review emails the person", async () => {
    await seedConfig(h);
    const userId = await seedUser(h);
    expect(await notifyCompliance(h.deps(), msg({ template: "verification_review", userId, checkId: newId() }))).toEqual({ do: "complete" });
    const sent = await sentOf("verification_review");
    expect(sent.map((m) => [m.channel, m.to])).toEqual([["email", EMAIL]]);
  });

  it("verification_review with refused sends the refusal variant", async () => {
    await seedConfig(h);
    const userId = await seedUser(h);
    expect(await notifyCompliance(h.deps(), msg({ template: "verification_review", userId, checkId: newId(), refused: true }))).toEqual({ do: "complete" });
    const sent = await sentOf("verification_review");
    expect(sent.at(-1)?.data).toEqual({ refused: "true" });
    expect(renderNotification("verification_review", sent.at(-1)?.data ?? {}).subject).toMatch(/couldn't verify/i);
  });

  it("limit_reached shows today's total, the balance and the tier to verify for, on the same Lagos day", async () => {
    await seedConfig(h);
    const clock = new FixedClock(NOW);
    const p = await seedPayout(h, clock, { amount: "200.00", credit: "1848.50" });
    const payload = { template: "limit_reached", userId: p.userId, day: "2026-12-08" };
    expect(await notifyCompliance(h.deps({ clock }), msg(payload))).toEqual({ do: "complete" });
    const [m] = await sentOf("limit_reached");
    expect([m?.channel, m?.to]).toEqual(["email", p.email]);
    expect(m?.data).toEqual({
      moved: "200.00",
      balance: "1,648.50",
      tier: "1",
      t1: "200",
      t2: "2,000",
      t3: "10,000",
      nextTier: "2",
      idNames: "BVN or NIN",
      verifyUrl: "http://localhost:3000/settings/verify",
    });
    const r = renderNotification("limit_reached", m?.data ?? {});
    expect(r.html).toContain("<strong>$2,000 a day</strong>");
    expect(r.text).toContain("Verify your BVN or NIN");
  });

  it("limit_reached offers no next tier when the next tier is switched off", async () => {
    await seedConfig(h, { tier2Enabled: false });
    const clock = new FixedClock(NOW);
    const p = await seedPayout(h, clock, { amount: "200.00", credit: "300.00" });
    await notifyCompliance(h.deps({ clock }), msg({ template: "limit_reached", userId: p.userId, day: "2026-12-08" }));
    const [m] = await sentOf("limit_reached");
    expect(m?.data["nextTier"]).toBe("");
    expect(renderNotification("limit_reached", m?.data ?? {}).html).not.toContain("Raise my limit");
  });

  it("a limit_reached for a Lagos day that has ended is not sent: the limit has reset", async () => {
    await seedConfig(h);
    const userId = await seedUser(h);
    // 23:30 UTC on the 8th is 00:30 on the 9th in Lagos.
    const late = h.deps({ clock: new FixedClock(new Date("2026-12-08T23:30:00Z")) });
    expect(await notifyCompliance(late, msg({ template: "limit_reached", userId, day: "2026-12-08" }))).toEqual({ do: "complete" });
    expect(await sentOf("limit_reached")).toEqual([]);
  });

  it("a person with no email completes without sending", async () => {
    await seedConfig(h);
    const userId = await seedUser(h, { contact: { kind: "phone", value: "+2348030000000" } });
    expect(await notifyCompliance(h.deps(), msg({ template: "verification_review", userId, checkId: newId() }))).toEqual({ do: "complete" });
    expect(await sentOf("verification_review")).toEqual([]);
  });

  it("a malformed payload is dead-lettered at once; an unknown notifier outcome is retried", async () => {
    await seedConfig(h);
    for (const bad of [
      null,
      { template: "contact_changed", userId: newId(), checkId: newId() },
      { template: "verification_review", userId: "nope", checkId: newId() },
      { template: "verification_review", userId: newId(), checkId: newId(), refused: "yes" },
      { template: "identity_verified", userId: newId(), checkId: newId(), kind: "passport", tier: 2, verifiedAt: NOW.toISOString() },
      { template: "identity_verified", userId: newId(), checkId: newId(), kind: "bvn", tier: 1, verifiedAt: NOW.toISOString() },
      { template: "identity_verified", userId: newId(), checkId: newId(), kind: "bvn", tier: 2, verifiedAt: "yesterday" },
      { template: "limit_reached", userId: newId(), day: "08-12-2026" },
    ]) {
      expect(await notifyCompliance(h.deps(), msg(bad)), JSON.stringify(bad)).toMatchObject({ do: "fail", maxAttempts: 1 });
    }
    const userId = await seedUser(h);
    const unsure = h.deps({ notifier: { send: async () => ({ kind: "unknown", evidence: "timeout" }) } });
    expect(await notifyCompliance(unsure, msg({ template: "verification_review", userId, checkId: newId() }))).toMatchObject({ do: "fail", maxAttempts: 5 });
  });

  it("the outbox loop routes notify.compliance to this handler", async () => {
    await seedConfig(h);
    const userId = await seedUser(h);
    await h.t.owner`delete from outbox`;
    await enqueue(h, "notify.compliance", "verification_review:x", { template: "verification_review", userId, checkId: newId() });
    expect(await runOutboxOnce(h.deps())).toBe(1);
    expect((await outboxRows(h))[0]).toMatchObject({ topic: "notify.compliance", status: "done" });
    expect((await sentOf("verification_review")).map((m) => m.to)).toEqual([EMAIL]);
  });
});
