import { newId, renderNotification } from "@settle/contracts";
import type { OutboxMessage } from "@settle/persistence";
import { depositAt } from "@settle/persistence/testing";
import type { Notifier } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { useWorker } from "../testing/harness.js";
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
    expect(r.html).toContain("$12.50 in, $0.00 out. Closing balance $12.50.");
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

  it("retries an unknown outcome, drops a refusal, and dead-letters what it cannot read", async () => {
    const userId = await ada();
    const answering = (kind: "unknown" | "rejected"): Notifier => ({ send: async () => (kind === "unknown" ? { kind, evidence: "timeout" } : { kind, code: "BAD", message: "refused" }) });
    expect(await notifyStatement(deps({ notifier: answering("unknown") }), msg({ userId, month: "2026-10" }))).toMatchObject({ do: "fail", maxAttempts: 5 });
    expect(await notifyStatement(deps({ notifier: answering("rejected") }), msg({ userId, month: "2026-10" }))).toEqual({ do: "complete" });
    for (const bad of [null, {}, { userId }, { userId: "x", month: "2026-10" }, { userId, month: "October" }]) {
      expect(await notifyStatement(deps(), msg(bad))).toMatchObject({ do: "fail", maxAttempts: 1 });
    }
    // Not yet ended, or nobody: there is no statement to send.
    expect(await notifyStatement(deps(), msg({ userId, month: "2026-11" }))).toMatchObject({ do: "fail", maxAttempts: 1 });
    expect(await notifyStatement(deps(), msg({ userId: newId(), month: "2026-10" }))).toEqual({ do: "complete" });
  });
});
