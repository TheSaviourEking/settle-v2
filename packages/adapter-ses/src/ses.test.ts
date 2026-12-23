import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import type { Logger } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { createSesEmail } from "./email.js";

const mail = { to: "ada@example.com", subject: "Your Settle code is 482 913", text: "Your Settle code is 482 913", html: "<p>Your Settle code is 482 913</p>" };

function logger() {
  const lines: string[] = [];
  const rec = (e: string, f?: Record<string, unknown>) => lines.push(JSON.stringify([e, f]));
  const log: Logger = { info: rec, warn: rec, error: rec, child: () => log };
  return { log, lines };
}
const awsError = (name: string, message = "VENDOR_TEXT", status = 400) =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } });

function mk(send: (cmd: SendEmailCommand, o?: { abortSignal?: AbortSignal }) => Promise<unknown>, extra: { configurationSet?: string; timeoutMs?: number } = {}) {
  const sent: SendEmailCommand[] = [];
  const { log, lines } = logger();
  const s = createSesEmail({
    region: "eu-west-1", accessKeyId: "AKIAEXAMPLE", secretAccessKey: "secret", fromEmail: "no-reply@example.com", fromName: "Settle",
    client: { send: async (c, o) => { sent.push(c); return send(c, o); } },
    log, ...extra,
  });
  return { s, sent, lines };
}

describe("ses email", () => {
  it("sends a simple SendEmail with from, to, subject, text and html", async () => {
    const { s, sent } = mk(async () => ({ MessageId: "x" }), { configurationSet: "settle-tx" });
    expect((await s.send(mail)).kind).toBe("ok");
    expect(sent[0]).toBeInstanceOf(SendEmailCommand);
    expect(sent[0]?.input).toEqual({
      FromEmailAddress: "Settle <no-reply@example.com>",
      Destination: { ToAddresses: ["ada@example.com"] },
      Content: { Simple: { Subject: { Data: mail.subject, Charset: "UTF-8" }, Body: { Text: { Data: mail.text, Charset: "UTF-8" }, Html: { Data: mail.html, Charset: "UTF-8" } } } },
      ConfigurationSetName: "settle-tx",
    });
  });
  it("omits the configuration set when none is given", async () => {
    const { s, sent } = mk(async () => ({}));
    await s.send(mail);
    expect(sent[0]?.input).not.toHaveProperty("ConfigurationSetName");
  });
  it.each(["SendingPausedException", "AccountSuspendedException"])("%s is PROVIDER_UNAVAILABLE", async (name) => {
    const { s } = mk(async () => { throw awsError(name); });
    const r = await s.send(mail);
    expect(r).toMatchObject({ kind: "rejected", code: "PROVIDER_UNAVAILABLE" });
    expect(JSON.stringify(r)).not.toContain("VENDOR_TEXT");
  });
  it("MessageRejected in the sandbox is PROVIDER_UNAVAILABLE; other MessageRejected is NOTIFY_REJECTED", async () => {
    const sandbox = mk(async () => { throw awsError("MessageRejected", "Email address is not verified. The following identities failed the check in region EU-WEST-1: ada@example.com"); });
    expect(await sandbox.s.send(mail)).toMatchObject({ kind: "rejected", code: "PROVIDER_UNAVAILABLE" });
    const other = mk(async () => { throw awsError("MessageRejected", "Illegal address"); });
    expect(await other.s.send(mail)).toMatchObject({ kind: "rejected", code: "NOTIFY_REJECTED" });
  });
  it("throttling and a connection never made are PROVIDER_UNAVAILABLE: definitely not sent", async () => {
    const never = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", syscall: "connect", $metadata: { attempts: 1 } });
    for (const e of [awsError("TooManyRequestsException"), awsError("ThrottlingException", "x", 503), awsError("Other", "x", 429), never]) {
      expect(await mk(async () => { throw e; }).s.send(mail)).toMatchObject({ kind: "rejected", code: "PROVIDER_UNAVAILABLE" });
    }
  });
  it("5xx and a lost connection are unknown", async () => {
    expect((await mk(async () => { throw Object.assign(new Error("x"), { code: "ECONNRESET", syscall: "read" }); }).s.send(mail)).kind).toBe("unknown");
    expect((await mk(async () => { throw awsError("InternalFailure", "x", 503); }).s.send(mail)).kind).toBe("unknown");
  });
  it("a timeout is unknown", async () => {
    const { s } = mk((_c, o) => new Promise((_r, rej) => o?.abortSignal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })))), { timeoutMs: 20 });
    expect((await s.send(mail)).kind).toBe("unknown");
  });
  it("other client errors are NOTIFY_REJECTED", async () => {
    expect(await mk(async () => { throw awsError("BadRequestException"); }).s.send(mail)).toMatchObject({ code: "NOTIFY_REJECTED" });
  });
  it("logs neither the code nor the recipient", async () => {
    const a = mk(async () => ({}));
    const b = mk(async () => { throw awsError("SendingPausedException", "ada@example.com 482913"); });
    await a.s.send(mail); await b.s.send(mail);
    const all = [...a.lines, ...b.lines].join("\n");
    expect(all).not.toMatch(/482|ada@example\.com/);
  });
});
