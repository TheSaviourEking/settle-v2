import { newId, parseUsd, renderNotification } from "@settle/contracts";
import { userAvailable } from "@settle/domain";
import { FixedClock } from "@settle/fakes";
import type { OutboxMessage } from "@settle/persistence";
import { beforeEach, describe, expect, it } from "vitest";
import { runOutboxOnce } from "../loops/outbox.js";
import { EMAIL, enqueue, outboxRows, seedUser, useWorker } from "../testing/harness.js";
import { seedConfig, seedPayout, setFlags } from "../testing/payouts.js";
import { notifyCompliance } from "./notifyCompliance.js";

const ORIGINS = { app: "https://app.settle.test", site: "https://settle.test" };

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
    expect(sent[0]?.data).toEqual({ username: "ada", tier: "2", dailyUsd: "2,000", nextDailyUsd: "", idName: "BVN", verifiedAt: NOW.toISOString(), url: "http://localhost:3000" });
    const r = renderNotification("identity_verified", sent[0]?.data ?? {}, ORIGINS);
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
    expect(sent.at(-1)?.data).toEqual({ refused: "true", refusedKind: "document" });
    expect(renderNotification("verification_review", sent.at(-1)?.data ?? {}, ORIGINS).subject).toMatch(/couldn't verify/i);
  });

  it("a refused payload without refusedKind renders the document variant", async () => {
    await seedConfig(h);
    const userId = await seedUser(h);
    await notifyCompliance(h.deps(), msg({ template: "verification_review", userId, checkId: newId(), refused: true }));
    const [m] = await sentOf("verification_review");
    expect(m?.data).toEqual({ refused: "true", refusedKind: "document" });
    expect(renderNotification("verification_review", m?.data ?? {}, ORIGINS).text).toMatch(/photo/i);
  });

  it("a refused payload names its kind: an ID, or a NIN and BVN pair", async () => {
    await seedConfig(h);
    const userId = await seedUser(h);
    for (const refusedKind of ["id", "id_pair"] as const) {
      await mark();
      expect(await notifyCompliance(h.deps(), msg({ template: "verification_review", userId, checkId: newId(), refused: true, refusedKind }))).toEqual({ do: "complete" });
      const [m] = await sentOf("verification_review");
      // A pair's refusal names both IDs, from the country config.
      expect(m?.data).toEqual(refusedKind === "id_pair" ? { refused: "true", refusedKind, ninLabel: "NIN", bvnLabel: "BVN" } : { refused: "true", refusedKind });
      const text = renderNotification("verification_review", m?.data ?? {}, ORIGINS).text;
      expect(text).not.toMatch(/photo/i);
      if (refusedKind === "id_pair") expect(text).toContain("We couldn't confirm that your BVN belongs to the person on your NIN");
    }
  });

  it("identity_verified for a pair names the NIN and BVN", async () => {
    await seedConfig(h);
    const userId = await seedUser(h);
    expect(await notifyCompliance(h.deps(), msg({ template: "identity_verified", userId, checkId: newId(), kind: "nin_bvn", tier: 2, verifiedAt: NOW.toISOString() }))).toEqual({ do: "complete" });
    const [m] = await sentOf("identity_verified");
    expect(m?.data).toMatchObject({ idName: "NIN and BVN" });
    expect(renderNotification("identity_verified", m?.data ?? {}, ORIGINS).text).toContain("NIN and BVN");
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
      idNames: "NIN and BVN",
      nextAsk: "Verify your NIN and BVN",
      verifyUrl: "http://localhost:3000/settings/verify",
    });
    const r = renderNotification("limit_reached", m?.data ?? {}, ORIGINS);
    expect(r.html).toContain("<strong>$2,000 a day</strong>");
    expect(r.html).toContain("Verify your NIN and BVN");
  });

  it("limits off: limit_reached is skipped, identity_verified still goes", async () => {
    await seedConfig(h);
    const clock = new FixedClock(NOW);
    const p = await seedPayout(h, clock, { amount: "200.00", credit: "1848.50" });
    await h.deps().uow.run((r) => r.accounts.setNotificationPrefs(p.userId, { requests: false, limits: false, statement: false }, NOW));
    h.logs.length = 0;
    expect(await notifyCompliance(h.deps({ clock }), msg({ template: "limit_reached", userId: p.userId, day: "2026-12-08" }))).toEqual({ do: "complete" });
    expect(await sentOf("limit_reached")).toEqual([]);
    expect(h.logs).toContainEqual({ event: "outbox.notify_skipped", topic: "notify.compliance", key: "k", reason: "turned_off" });
    // Identity results always go.
    await notifyCompliance(h.deps({ clock }), msg({ template: "identity_verified", userId: p.userId, checkId: newId(), kind: "nin", tier: 2, verifiedAt: NOW.toISOString() }));
    await notifyCompliance(h.deps({ clock }), msg({ template: "verification_review", userId: p.userId, checkId: newId() }));
    expect(await sentOf("identity_verified")).toHaveLength(1);
    expect(await sentOf("verification_review")).toHaveLength(1);
  });

  it("limit_reached queued by a refusal below the limit says so; at the limit it says the limit was reached", async () => {
    await seedConfig(h);
    const clock = new FixedClock(NOW);
    const p = await seedPayout(h, clock, { amount: "199.99", credit: "300.00" });
    await notifyCompliance(h.deps({ clock }), msg({ template: "limit_reached", userId: p.userId, day: "2026-12-08" }));
    const [below] = await sentOf("limit_reached");
    expect(below?.data).toMatchObject({ under: "true", moved: "199.99", tier: "1", t1: "200" });
    expect(renderNotification("limit_reached", below?.data ?? {}, ORIGINS).subject).toBe("That would go over today's limit");
    // The same day's money out, against a limit it equals exactly.
    await h.t.owner`update payouts set amount_usd = ${parseUsd("200.00").toString()} where user_id = ${p.userId}`;
    await mark();
    await notifyCompliance(h.deps({ clock }), msg({ template: "limit_reached", userId: p.userId, day: "2026-12-08" }));
    const [at] = await sentOf("limit_reached");
    expect(at?.data).not.toHaveProperty("under");
    expect(renderNotification("limit_reached", at?.data ?? {}, ORIGINS).subject).toBe("You've reached today's limit");
  });

  it("limit_reached says what was true when it was queued, not what the balance says when it is sent", async () => {
    await seedConfig(h);
    const clock = new FixedClock(NOW);
    const p = await seedPayout(h, clock, { amount: "200.00", credit: "300.00" });
    const send = async (limit: "reached" | "over") => {
      await mark();
      await notifyCompliance(h.deps({ clock }), msg({ template: "limit_reached", userId: p.userId, day: "2026-12-08", limit }));
      const [m] = await sentOf("limit_reached");
      return { data: m?.data, mail: renderNotification("limit_reached", m?.data ?? {}, ORIGINS) };
    };
    // At the limit now, but queued by a refusal below it.
    expect((await send("over")).mail.subject).toBe("That would go over today's limit");
    const atLimit = await send("reached");
    expect(atLimit.mail.subject).toBe("You've reached today's limit");
    expect(atLimit.mail.text).toContain("$200.00");
    // Some of it has since come back: still "reached", with no smaller figure passed off as the limit.
    await h.t.owner`update payouts set amount_usd = ${parseUsd("150.00").toString()} where user_id = ${p.userId}`;
    const released = await send("reached");
    expect(released.data).toMatchObject({ released: "true" });
    expect(released.mail.subject).toBe("You've reached today's limit");
    expect(released.mail.text).toContain("You reached today's limit earlier. Your balance of $100.00 is safe, and the limit resets at midnight, Lagos time.");
    expect(`${released.mail.text} ${released.mail.html}`).not.toMatch(/\$150|You've moved/);
    expect((await send("over")).mail.text).toContain("You've moved $150.00 of your $200 today.");
  });

  it("limit_reached with nothing moved today does not say the limit was reached", async () => {
    await seedConfig(h);
    const userId = await seedUser(h);
    // Sign-up opens the balance account; `seedUser` does not.
    await h.deps().uow.run((r) => r.ledger.ensureAccount(userAvailable(userId), "user_available"));
    await notifyCompliance(h.deps({ clock: new FixedClock(NOW) }), msg({ template: "limit_reached", userId, day: "2026-12-08" }));
    const [m] = await sentOf("limit_reached");
    expect(m?.data).toMatchObject({ under: "true", moved: "0.00" });
    expect(renderNotification("limit_reached", m?.data ?? {}, ORIGINS).text).toContain("You haven't moved any money today, and your limit is $200 a day.");
  });

  it("limit_reached names the IDs Tier 2 asks for", async () => {
    await seedConfig(h);
    const clock = new FixedClock(NOW);
    const p = await seedPayout(h, clock, { amount: "200.00", credit: "300.00" });
    const flags = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true };
    for (const [version, tier2RequiresBvn, idNames] of [
      [2, true, "NIN and BVN"],
      [3, false, "NIN"],
    ] as const) {
      await setFlags(h, version, { ...flags, tier2RequiresBvn }, new Date(0));
      await mark();
      await notifyCompliance(h.deps({ clock }), msg({ template: "limit_reached", userId: p.userId, day: "2026-12-08" }));
      const [m] = await sentOf("limit_reached");
      expect(m?.data).toMatchObject({ idNames, nextAsk: `Verify your ${idNames}` });
      expect(renderNotification("limit_reached", m?.data ?? {}, ORIGINS).html).toContain(`Verify your ${idNames}`);
    }
  });

  it("limit_reached asks for a document when the next tier is 3, and for nothing while an ID is missing", async () => {
    await seedConfig(h, { tier3Enabled: true });
    const clock = new FixedClock(NOW);
    const p = await seedPayout(h, clock, { amount: "200.00", credit: "300.00" });
    await h.t.owner`update users set tier = 2 where id = ${p.userId}`;
    // At Tier 2's daily limit.
    await h.t.owner`update payouts set amount_usd = ${parseUsd("2000.00").toString()} where user_id = ${p.userId}`;
    const holds = (kind: "nin" | "bvn", number: string) => h.deps().uow.run((r) => r.compliance.setIdNumber(p.userId, kind, number, NOW));
    await holds("nin", "12345678902");
    // A NIN only, with the flag on: Tier 3 waits for the BVN, so nothing is asked.
    await notifyCompliance(h.deps({ clock }), msg({ template: "limit_reached", userId: p.userId, day: "2026-12-08" }));
    const [missing] = await sentOf("limit_reached");
    expect(missing?.data).toMatchObject({ tier: "2", nextTier: "", nextAsk: "" });
    expect(renderNotification("limit_reached", missing?.data ?? {}, ORIGINS).html).not.toContain("Raise my limit");
    // Both IDs: the next ask is the document.
    await holds("bvn", "22345678901");
    await mark();
    await notifyCompliance(h.deps({ clock }), msg({ template: "limit_reached", userId: p.userId, day: "2026-12-08" }));
    const [both] = await sentOf("limit_reached");
    expect(both?.data).toMatchObject({ tier: "2", nextTier: "3", nextAsk: "Add an ID document" });
    expect(renderNotification("limit_reached", both?.data ?? {}, ORIGINS).html).toContain("Your money is safe. Add an ID document to raise it to");
  });

  it("limit_reached offers no next tier when the next tier is switched off", async () => {
    await seedConfig(h, { tier2Enabled: false });
    const clock = new FixedClock(NOW);
    const p = await seedPayout(h, clock, { amount: "200.00", credit: "300.00" });
    await notifyCompliance(h.deps({ clock }), msg({ template: "limit_reached", userId: p.userId, day: "2026-12-08" }));
    const [m] = await sentOf("limit_reached");
    expect(m?.data["nextTier"]).toBe("");
    expect(renderNotification("limit_reached", m?.data ?? {}, ORIGINS).html).not.toContain("Raise my limit");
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

  it("a malformed payload is dead-lettered at once; an unknown outcome or an unavailable sender is retried", async () => {
    await seedConfig(h);
    for (const bad of [
      null,
      { template: "contact_changed", userId: newId(), checkId: newId() },
      { template: "verification_review", userId: "nope", checkId: newId() },
      { template: "verification_review", userId: newId(), checkId: newId(), refused: "yes" },
      { template: "verification_review", userId: newId(), checkId: newId(), refused: true, refusedKind: "passport" },
      { template: "verification_review", userId: newId(), checkId: newId(), refusedKind: "id" },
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
    const down = h.deps({ notifier: { send: async () => ({ kind: "rejected", code: "PROVIDER_UNAVAILABLE", message: "x" }) } });
    expect(await notifyCompliance(down, msg({ template: "verification_review", userId, checkId: newId() }))).toMatchObject({ do: "fail", maxAttempts: 5 });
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
