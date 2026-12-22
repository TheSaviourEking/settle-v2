import { newId, renderNotification } from "@settle/contracts";
import { FixedClock } from "@settle/fakes";
import type { OutboxMessage } from "@settle/persistence";
import { describe, expect, it } from "vitest";
import { EMAIL, seedUser, useWorker } from "../testing/harness.js";
import { notifyAccount } from "./notifyAccount.js";

const h = useWorker();
const msg = (payload: unknown): OutboxMessage => ({ id: newId(), topic: "notify.account", key: "k", payload, attempts: 0 });
const welcome = (userId: string) => msg({ template: "welcome", userId });
const setWallet = (userId: string, status: "ready" | "needs_review") => h.t.owner`update users set wallet_status = ${status} where id = ${userId}`;
/** A user whose wallet is set up, as sign-up leaves them a few seconds later. */
async function readyUser(over?: Parameters<typeof seedUser>[1]): Promise<string> {
  const userId = await seedUser(h, over);
  await setWallet(userId, "ready");
  return userId;
}
/** `ms` after the person signed up. */
async function after(userId: string, ms: number): Promise<FixedClock> {
  const [u] = await h.t.owner<{ created_at: Date }[]>`select created_at from users where id = ${userId}`;
  if (!u) throw new Error("no user");
  return new FixedClock(new Date(u.created_at.getTime() + ms));
}
const skips = () => h.logs.filter((l) => l.event === "outbox.notify_skipped").map((l) => l["reason"]);

describe("notify.account", () => {
  it("welcomes an email contact by their whole name, with their link and Mark", async () => {
    const userId = await readyUser();
    h.logs.length = 0;
    expect(await notifyAccount(h.deps(), welcome(userId))).toEqual({ do: "complete" });
    const m = (await h.notifier.sent()).at(-1);
    expect(m).toMatchObject({ channel: "email", to: EMAIL, template: "welcome" });
    expect(m?.data).toEqual({ username: "ada", name: "Ada Okonkwo" });
    expect(renderNotification("welcome", m?.data ?? {}, { app: "https://app.settle.test", site: "https://settle.test" }).subject).toBe("Your link is ready: settle.test/ada");
    expect(JSON.stringify(h.logs)).not.toContain(EMAIL);
  });

  it("a phone-only account gets no welcome and the job completes", async () => {
    const userId = await readyUser({ contact: { kind: "phone", value: "+2348030000001" } });
    const before = (await h.notifier.sent()).length;
    h.logs.length = 0;
    expect(await notifyAccount(h.deps(), welcome(userId))).toEqual({ do: "complete" });
    expect((await h.notifier.sent()).length).toBe(before);
    expect(h.logs.filter((l) => l.event === "outbox.notify_skipped").map((l) => l["reason"])).toEqual(["no_email"]);
  });

  it("a malformed payload or unknown user is dead-lettered or skipped; an unknown outcome or an unavailable sender is retried", async () => {
    expect(await notifyAccount(h.deps(), msg({ template: "welcome", userId: "nope" }))).toMatchObject({ do: "fail", maxAttempts: 1 });
    expect(await notifyAccount(h.deps(), msg({ template: "other", userId: newId() }))).toMatchObject({ do: "fail", maxAttempts: 1 });
    expect(await notifyAccount(h.deps(), welcome(newId()))).toEqual({ do: "complete" });
    const userId = await readyUser();
    const unsure = h.deps({ notifier: { send: async () => ({ kind: "unknown", evidence: "timeout" }) } });
    expect(await notifyAccount(unsure, welcome(userId))).toMatchObject({ do: "fail", maxAttempts: 5 });
    const down = h.deps({ notifier: { send: async () => ({ kind: "rejected", code: "PROVIDER_UNAVAILABLE", message: "x" }) } });
    expect(await notifyAccount(down, welcome(userId))).toMatchObject({ do: "fail", maxAttempts: 5 });
  });

  it("waits for the wallet, looking again soon at first and less often later, then sends once", async () => {
    const userId = await seedUser(h);
    const before = (await h.notifier.sent()).length;
    const deps = async (ms: number) => h.deps({ clock: await after(userId, ms) });
    expect(await notifyAccount(await deps(0), welcome(userId))).toEqual({ do: "defer", delayMs: 5_000 });
    expect(await notifyAccount(await deps(40_000), welcome(userId))).toEqual({ do: "defer", delayMs: 40_000 });
    expect(await notifyAccount(await deps(6 * 3_600_000), welcome(userId))).toEqual({ do: "defer", delayMs: 1_800_000 });
    // The last wait ends when the day does.
    expect(await notifyAccount(await deps(86_400_000 - 60_000), welcome(userId))).toEqual({ do: "defer", delayMs: 60_000 });
    expect((await h.notifier.sent()).length).toBe(before);
    await setWallet(userId, "ready");
    expect(await notifyAccount(await deps(86_400_000 - 30_000), welcome(userId))).toEqual({ do: "complete" });
    expect((await h.notifier.sent()).slice(before).map((m) => m.template)).toEqual(["welcome"]);
  });

  it("never says the link is ready while the wallet needs a person, and gives up 24 hours after sign-up", async () => {
    const userId = await seedUser(h);
    await setWallet(userId, "needs_review");
    const before = (await h.notifier.sent()).length;
    h.logs.length = 0;
    expect(await notifyAccount(h.deps({ clock: await after(userId, 60_000) }), welcome(userId))).toMatchObject({ do: "defer" });
    expect(skips()).toEqual([]);
    expect(await notifyAccount(h.deps({ clock: await after(userId, 86_400_000) }), welcome(userId))).toEqual({ do: "complete" });
    expect(skips()).toEqual(["wallet_never_ready"]);
    expect((await h.notifier.sent()).length).toBe(before);
    expect(JSON.stringify(h.logs)).not.toContain(EMAIL);
  });
});
