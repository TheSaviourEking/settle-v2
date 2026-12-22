import { newId, renderNotification, usd } from "@settle/contracts";
import { depositEntry } from "@settle/domain";
import type { OutboxMessage } from "@settle/persistence";
import { depositAt, journalAt } from "@settle/persistence/testing";
import type { Notifier } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { runOutboxOnce } from "../loops/outbox.js";
import { enqueue, outboxRows, useWorker } from "../testing/harness.js";
import { notifyStatement } from "./notifyStatement.js";

const ORIGINS = { app: "https://app.settle.test", site: "https://settle.test" };
const EMAIL = "ada.private@example.com";

const h = useWorker();
const msg = (payload: unknown): OutboxMessage => ({ id: newId(), topic: "notify.statement", key: "k", payload, attempts: 0 });
const deps = (over: Parameters<typeof h.deps>[0] = {}) => h.deps({ clock: { now: () => new Date("2026-11-01T07:00:00Z") }, ...over });

/** Ada was paid $12.50 in October. */
async function ada(contact: { kind: "email" | "phone"; value: string } = { kind: "email", value: EMAIL }): Promise<string> {
  const id = newId();
  await h.t.owner`insert into users (id, username, display_name, created_at) values (${id}, 'ada', 'Ada', '2026-09-01T00:00:00Z')`;
  await h.t.owner`insert into contacts (kind, value, user_id) values (${contact.kind}, ${contact.value}, ${id})`;
  await depositAt(h.t.owner, "2026-10-05T10:00:00Z", { userId: id, amount: 12_500_000n });
  return id;
}
const sentNow = async () => (await h.notifier.sent()).filter((m) => m.template === "monthly_statement");

describe("notify.statement", () => {
  it("emails the month's figures with a link to the page, and logs no address or amount", async () => {
    const userId = await ada();
    const before = (await sentNow()).length;
    h.logs.length = 0;
    expect(await notifyStatement(deps(), msg({ userId, month: "2026-10" }))).toEqual({ do: "complete" });
    const sent = (await sentNow()).slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ channel: "email", to: EMAIL });
    const r = renderNotification("monthly_statement", sent[0]?.data ?? {}, ORIGINS);
    expect(r.subject).toBe("Your October statement");
    expect(r.html).toContain("$12.50 in, $0.00 out.");
    expect(r.text).not.toMatch(/closing|opening/i);
    expect(r.text).toContain(`${ORIGINS.app}/statements/2026-10`);
    expect(JSON.stringify(h.logs)).not.toContain(EMAIL);
    expect(JSON.stringify(h.logs)).not.toContain("12.50");
  });

  it("hide amounts on: the email carries none", async () => {
    const userId = await ada();
    await h.deps().uow.run((r) => r.accounts.setNotificationPrefs(userId, { hideAmounts: true }, new Date()));
    const before = (await sentNow()).length;
    await notifyStatement(deps(), msg({ userId, month: "2026-10" }));
    const data = (await sentNow())[before]?.data ?? {};
    expect(data).toEqual({ month: "2026-10", hideAmounts: "true" });
    expect(JSON.stringify(renderNotification("monthly_statement", data, ORIGINS))).not.toContain("12.50");
  });

  it("switched off after it was queued, or no email address: nothing is sent", async () => {
    const userId = await ada();
    const before = (await sentNow()).length;
    h.logs.length = 0;
    await h.deps().uow.run((r) => r.accounts.setNotificationPrefs(userId, { statement: false }, new Date()));
    expect(await notifyStatement(deps(), msg({ userId, month: "2026-10" }))).toEqual({ do: "complete" });
    expect(h.logs).toContainEqual({ event: "outbox.notify_skipped", topic: "notify.statement", key: "k", reason: "turned_off" });
    await h.deps().uow.run((r) => r.accounts.setNotificationPrefs(userId, { statement: true }, new Date()));
    await h.t.owner`delete from contacts where user_id = ${userId}`;
    await h.t.owner`insert into contacts (kind, value, user_id) values ('phone', '+2348035550199', ${userId})`;
    expect(await notifyStatement(deps(), msg({ userId, month: "2026-10" }))).toEqual({ do: "complete" });
    expect(h.logs).toContainEqual({ event: "outbox.notify_skipped", topic: "notify.statement", key: "k", reason: "no_email" });
    expect((await sentNow()).length).toBe(before);
  });

  it("handled after the 7th it is not sent, though it was queued in time", async () => {
    const userId = await ada();
    const before = (await sentNow()).length;
    h.logs.length = 0;
    const late = deps({ clock: { now: () => new Date("2026-11-07T23:00:00.000Z") } });
    expect(await notifyStatement(late, msg({ userId, month: "2026-10" }))).toEqual({ do: "complete" });
    expect(h.logs).toContainEqual({ event: "outbox.notify_skipped", topic: "notify.statement", key: "k", reason: "too_late" });
    expect((await sentNow()).length).toBe(before);
  });

  it("a statement that cannot be built is dead-lettered at once and alerts, without an amount", async () => {
    const userId = await ada();
    // A move between available and reserved that changes the person's money: no row can hold it.
    const bad = depositEntry({ userId, provider: "fake", providerAccountId: userId, asset: "USDC", chain: "base", txHash: `0x${"ab".repeat(32)}`, logIndex: 0, amount: usd(7_770_000n) });
    await journalAt(h.t.owner, "2026-10-06T10:00:00Z", { ...bad, kind: "payout_reserve" });
    h.logs.length = 0;
    expect(await notifyStatement(deps(), msg({ userId, month: "2026-10" }))).toEqual({ do: "fail", error: "statement could not be built: unplaced_entry", maxAttempts: 1 });
    expect(h.logs).toEqual([{ event: "statement.build_failed", userId, month: "2026-10", kind: "unplaced_entry" }]);
    // Nobody to build it for, or a month not yet ended, is the same kind of fault.
    h.logs.length = 0;
    expect(await notifyStatement(deps(), msg({ userId, month: "2026-11" }))).toMatchObject({ do: "fail", maxAttempts: 1 });
    expect(h.logs).toEqual([{ event: "statement.build_failed", userId, month: "2026-11", kind: "no_statement" }]);
  });

  const refusing: Notifier = { send: async () => ({ kind: "rejected", code: "PROVIDER_UNAVAILABLE", message: "x" }) };

  it("retries a definite failure over hours, and never past the send window", async () => {
    const userId = await ada();
    const at = (now: string, attempts: number) =>
      notifyStatement(deps({ notifier: refusing, clock: { now: () => new Date(now) } }), { ...msg({ userId, month: "2026-10" }), attempts });
    const waits: number[] = [];
    for (let attempts = 0; attempts < 5; attempts++) {
      const action = await at("2026-11-01T07:00:00Z", attempts);
      expect(action).toMatchObject({ do: "fail", maxAttempts: 6 });
      waits.push((action.do === "fail" && action.retryInMs) || 0);
    }
    expect(waits.map((ms) => ms / 60_000)).toEqual([5, 30, 120, 240, 480]);
    // The last one is the last.
    expect(await at("2026-11-01T07:00:00Z", 5)).toEqual({ do: "fail", error: "sender unavailable", maxAttempts: 6 });
    // A retry that would land on or after the 8th is not scheduled: the message is dead now.
    expect(await at("2026-11-07T21:30:00Z", 2)).toEqual({ do: "fail", error: "sender unavailable", maxAttempts: 3 });
    expect(await at("2026-11-07T21:30:00Z", 1)).toMatchObject({ do: "fail", maxAttempts: 6, retryInMs: 30 * 60_000 });
  });

  it("never sends again when it may have arrived: an unknown outcome or a send that threw", async () => {
    const userId = await ada();
    const unsure: Notifier[] = [{ send: async () => ({ kind: "unknown", evidence: "timeout" }) }, { send: async () => Promise.reject(new Error("socket ada.private@example.com")) }];
    for (const notifier of unsure) {
      h.logs.length = 0;
      expect(await notifyStatement(deps({ notifier }), msg({ userId, month: "2026-10" }))).toEqual({ do: "complete" });
      expect(h.logs).toContainEqual({ event: "outbox.notify_unknown", topic: "notify.statement", key: "k" });
      expect(JSON.stringify(h.logs)).not.toContain(EMAIL);
    }
  });

  /** The books cannot be read: not a StatementError, the sort that passes. */
  const down = (): Parameters<typeof h.deps>[0] => ({ uow: { run: async () => Promise.reject(Object.assign(new Error("connection to ada.private@example.com lost"), { name: "PostgresError" })) } });

  it("retries an error while building, and alerts when the retries run out", async () => {
    const userId = await ada();
    h.logs.length = 0;
    expect(await notifyStatement(deps(down()), msg({ userId, month: "2026-10" }))).toMatchObject({ do: "fail", retryInMs: 5 * 60_000 });
    expect(h.logs).toEqual([]);
    expect(await notifyStatement(deps(down()), { ...msg({ userId, month: "2026-10" }), attempts: 5 })).toMatchObject({ do: "fail", maxAttempts: 6 });
    expect(h.logs).toEqual([{ event: "statement.build_failed", userId, month: "2026-10", kind: "PostgresError" }]);
  });

  describe("through the outbox", () => {
    const hanging: Notifier = { send: () => new Promise(() => {}) };
    /** One pass over a queued statement that has had `attempts` tries. */
    async function pass(over: Parameters<typeof h.deps>[0], attempts = 0) {
      const userId = await ada();
      await enqueue(h, "notify.statement", `statement:${userId}:2026-10`, { userId, month: "2026-10" });
      await h.t.owner`update outbox set attempts = ${attempts} where topic = 'notify.statement'`;
      h.logs.length = 0;
      expect(await runOutboxOnce(deps({ handlerTimeoutMs: 300, ...over }), () => false, { only: ["notify.statement"] })).toBe(1);
      const [row] = await outboxRows(h, "notify.statement");
      return { userId, row, alerts: h.logs.filter((l) => l.event === "statement.build_failed") };
    }
    const minutesAhead = (s: number | undefined) => Math.round((s ?? 0) / 60);

    it("a send that definitely failed waits this topic's own time", async () => {
      const { row } = await pass({ notifier: refusing });
      expect(row).toMatchObject({ status: "pending", attempts: 1 });
      expect(minutesAhead(row?.in_future_s)).toBe(5);
    });

    it("so does a handler that timed out", async () => {
      const { row, alerts } = await pass({ notifier: hanging }, 1);
      expect(row).toMatchObject({ status: "pending", attempts: 2 });
      expect(minutesAhead(row?.in_future_s)).toBe(30);
      expect(alerts).toEqual([]);
    });

    it("a timeout is never retried past the send window", async () => {
      const { row } = await pass({ notifier: hanging, clock: { now: () => new Date("2026-11-07T22:30:00Z") } }, 1);
      expect(row).toMatchObject({ status: "dead", attempts: 2 });
    });

    it("a statement that never finishes building alerts once it is dead", async () => {
      const stuck = { uow: { run: () => new Promise<never>(() => {}) } };
      const { userId, row, alerts } = await pass(stuck, 5);
      expect(row?.status).toBe("dead");
      expect(alerts).toEqual([{ event: "statement.build_failed", userId, month: "2026-10", kind: "timeout" }]);
    });

    it("a send that times out for the last time is not a statement that could not be built", async () => {
      const { row, alerts } = await pass({ notifier: hanging }, 5);
      expect(row?.status).toBe("dead");
      expect(alerts).toEqual([]);
    });
  });

  it("drops a refusal, and dead-letters what it cannot read", async () => {
    const userId = await ada();
    const refused: Notifier = { send: async () => ({ kind: "rejected", code: "NOTIFY_REJECTED", message: "refused" }) };
    expect(await notifyStatement(deps({ notifier: refused }), msg({ userId, month: "2026-10" }))).toEqual({ do: "complete" });
    for (const bad of [null, {}, { userId }, { userId: "x", month: "2026-10" }, { userId, month: "October" }]) {
      expect(await notifyStatement(deps(), msg(bad))).toMatchObject({ do: "fail", maxAttempts: 1 });
    }
    // Nobody: nothing to send.
    expect(await notifyStatement(deps(), msg({ userId: newId(), month: "2026-10" }))).toEqual({ do: "complete" });
  });
});
