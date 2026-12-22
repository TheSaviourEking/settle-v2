import { createBrevoEmail } from "@settle/adapter-brevo";
import { createZeptoMailEmail } from "@settle/adapter-zeptomail";
import { createRoutedNotifier, requestCode } from "@settle/application";
import { renderNotification } from "@settle/contracts";
import type { Logger, Notifier } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { runOutboxOnce } from "../loops/outbox.js";
import { EMAIL, enqueue, outboxRows, seedUser, useWorker } from "../testing/harness.js";

const h = useWorker();
const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => quiet };
const ORIGINS = { app: "https://app.settle.test", site: "https://settle.test" };

/** The real senders and router over a fake network: ZeptoMail first, Brevo second, each answering with `status`. */
const calls: Array<{ host: string; body: string }> = [];
function senders(status: { zeptomail: number; brevo: number }): Notifier {
  const fake = (async (url: string, init: RequestInit) => {
    const host = new URL(url).hostname;
    calls.push({ host, body: String(init.body) });
    return new Response("{}", { status: host.includes("zeptomail") ? status.zeptomail : status.brevo });
  }) as unknown as typeof fetch;
  const from = { fromEmail: "hello@example.com", fromName: "Settle", fetch: fake, log: quiet };
  return createRoutedNotifier({
    email: createZeptoMailEmail({ token: "t", ...from }),
    emailFallback: createBrevoEmail({ apiKey: "k", ...from }),
    sms: { send: async () => { throw new Error("no SMS here"); } },
    render: (t, d) => renderNotification(t, d, ORIGINS),
  });
}
const hosts = () => calls.map((c) => c.host);
beforeEach(() => void (calls.length = 0));

describe("a rate-limited main sender", () => {
  const code = (notifier: Notifier) =>
    requestCode({ ...h.deps({ notifier }), pepper: "p", random: { bytes: (n) => new Uint8Array(n), digits: () => "482913" } }, { contact: { kind: "email", value: EMAIL }, ip: "1.1.1.1" });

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
    await runOutboxOnce(h.deps({ notifier: senders({ zeptomail: 429, brevo: 201 }) }));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "done", attempts: 0 });
    expect(hosts()).toEqual(["api.zeptomail.com", "api.brevo.com"]);
    expect(calls[1]?.body).toContain("$5.00");
  });

  it("a payment notice both refuse is retried, and goes once one of them is back", async () => {
    await paid();
    await runOutboxOnce(h.deps({ notifier: senders({ zeptomail: 429, brevo: 429 }) }));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "pending", attempts: 1 });
    await h.t.owner`update outbox set available_at = now()`;
    await runOutboxOnce(h.deps({ notifier: senders({ zeptomail: 201, brevo: 429 }) }));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "done" });
    expect(hosts()).toEqual(["api.zeptomail.com", "api.brevo.com", "api.zeptomail.com"]);
  });
});
