import { newId, renderNotification } from "@settle/contracts";
import type { OutboxMessage } from "@settle/persistence";
import { describe, expect, it } from "vitest";
import { EMAIL, seedUser, useWorker } from "../testing/harness.js";
import { notifyAccount } from "./notifyAccount.js";

const h = useWorker();
const msg = (payload: unknown): OutboxMessage => ({ id: newId(), topic: "notify.account", key: "k", payload, attempts: 0 });
const welcome = (userId: string) => msg({ template: "welcome", userId });

describe("notify.account", () => {
  it("welcomes an email contact by first name, with their link and Mark", async () => {
    const userId = await seedUser(h);
    h.logs.length = 0;
    expect(await notifyAccount(h.deps(), welcome(userId))).toEqual({ do: "complete" });
    const m = (await h.notifier.sent()).at(-1);
    expect(m).toMatchObject({ channel: "email", to: EMAIL, template: "welcome" });
    expect(m?.data).toEqual({ username: "ada", name: "Ada" });
    expect(renderNotification("welcome", m?.data ?? {}, { app: "https://app.settle.test", site: "https://settle.test" }).subject).toBe("Your link is ready: settle.test/ada");
    expect(JSON.stringify(h.logs)).not.toContain(EMAIL);
  });

  it("a phone-only account gets no welcome and the job completes", async () => {
    const userId = await seedUser(h, { contact: { kind: "phone", value: "+2348030000001" } });
    const before = (await h.notifier.sent()).length;
    h.logs.length = 0;
    expect(await notifyAccount(h.deps(), welcome(userId))).toEqual({ do: "complete" });
    expect((await h.notifier.sent()).length).toBe(before);
    expect(h.logs.filter((l) => l.event === "outbox.notify_skipped").map((l) => l["reason"])).toEqual(["no_email"]);
  });

  it("a malformed payload or unknown user is dead-lettered or skipped; an unknown notifier outcome is retried", async () => {
    expect(await notifyAccount(h.deps(), msg({ template: "welcome", userId: "nope" }))).toMatchObject({ do: "fail", maxAttempts: 1 });
    expect(await notifyAccount(h.deps(), msg({ template: "other", userId: newId() }))).toMatchObject({ do: "fail", maxAttempts: 1 });
    expect(await notifyAccount(h.deps(), welcome(newId()))).toEqual({ do: "complete" });
    const userId = await seedUser(h);
    const unsure = h.deps({ notifier: { send: async () => ({ kind: "unknown", evidence: "timeout" }) } });
    expect(await notifyAccount(unsure, welcome(userId))).toMatchObject({ do: "fail", maxAttempts: 5 });
  });
});
