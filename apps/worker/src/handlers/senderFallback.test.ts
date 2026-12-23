import { requestCode } from "@settle/application";
import { loadEnv } from "@settle/config";
import type { Notifier } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { composeWorker } from "../compose.js";
import { runOutboxOnce } from "../loops/outbox.js";
import { EMAIL, enqueue, outboxRows, seedUser, useWorker } from "../testing/harness.js";

const h = useWorker();

const calls: Array<{ host: string; body: string }> = [];
/** The notifier the worker really builds, ZeptoMail first and Brevo second, over a network that answers with `status`. */
async function senders(status: { zeptomail: number; brevo: number }): Promise<Notifier> {
  const fake = (async (url: string, init: RequestInit) => {
    const host = new URL(url).hostname;
    calls.push({ host, body: String(init.body) });
    return new Response("{}", { status: host.includes("zeptomail") ? status.zeptomail : status.brevo });
  }) as unknown as typeof fetch;
  const env = loadEnv({
    NODE_ENV: "test",
    SETTLE_ENV: "ci",
    PROVIDERS: "fake",
    EMAIL_PROVIDER: "zeptomail",
    EMAIL_FALLBACK: "brevo",
    SMS_PROVIDER: "fake",
    ZEPTOMAIL_TOKEN: "synthetic",
    ZEPTOMAIL_FROM_EMAIL: "hello@example.com",
    BREVO_API_KEY: "synthetic",
    BREVO_FROM_EMAIL: "hello@example.com",
    DATABASE_URL: h.t.ownerUrl,
    DATABASE_APP_URL: "postgres://unused:unused@localhost:1/unused",
    CODE_PEPPER: "p".repeat(32),
    WEB_ORIGIN: "http://localhost:3000",
    CHAIN_HOOK_SECRET: "chain-hook-secret-0123456789",
    BASE_START_BLOCK: "1",
  });
  return (await composeWorker(env, { db: h.t.db, log: h.deps().log, fetch: fake })).deps.notifier;
}
const hosts = () => calls.map((c) => c.host);
beforeEach(() => void (calls.length = 0));

describe("a rate-limited main sender", () => {
  const code = async (notifier: Promise<Notifier>) =>
    requestCode({ ...h.deps({ notifier: await notifier }), pepper: "p", random: { bytes: (n) => new Uint8Array(n), digits: () => "482913" } }, { contact: { kind: "email", value: EMAIL }, ip: "1.1.1.1" });

  it("a sign-in code still goes, by the second sender", async () => {
    expect(await code(senders({ zeptomail: 429, brevo: 201 }))).toEqual({ kind: "ok", value: { sent: true } });
    expect(hosts()).toEqual(["api.zeptomail.com", "api.brevo.com"]);
    expect(calls[1]?.body).toContain("482 913");
  });

  it("a sign-in code both refuse is a calm failure the person can try again, never a code said to be sent", async () => {
    expect(await code(senders({ zeptomail: 429, brevo: 429 }))).toMatchObject({ kind: "rejected", code: "PROVIDER_UNAVAILABLE" });
    expect(await code(senders({ zeptomail: 201, brevo: 201 }))).toMatchObject({ kind: "ok" });
  });

  async function paid(): Promise<void> {
    const userId = await seedUser(h);
    await h.t.owner`delete from outbox`;
    await enqueue(h, "notify.payment_received", "deposit:d1", { userId, depositId: null, serial: null, amount: "5000000", payerName: null });
  }

  it("a payment notice still goes, by the second sender", async () => {
    await paid();
    await runOutboxOnce(h.deps({ notifier: await senders({ zeptomail: 429, brevo: 201 }) }));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "done", attempts: 0 });
    expect(hosts()).toEqual(["api.zeptomail.com", "api.brevo.com"]);
    expect(calls[1]?.body).toContain("$5.00");
  });

  it("a payment notice both refuse is retried, and goes once one of them is back", async () => {
    await paid();
    await runOutboxOnce(h.deps({ notifier: await senders({ zeptomail: 429, brevo: 429 }) }));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "pending", attempts: 1 });
    await h.t.owner`update outbox set available_at = now()`;
    await runOutboxOnce(h.deps({ notifier: await senders({ zeptomail: 201, brevo: 429 }) }));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "done" });
    expect(hosts()).toEqual(["api.zeptomail.com", "api.brevo.com", "api.zeptomail.com"]);
  });
});
