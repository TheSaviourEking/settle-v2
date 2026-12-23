import { ok, rejected, renderNotification, unknown, type Outcome } from "@settle/contracts";
import type { EmailSender, SmsSender } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { createRoutedNotifier, unconfiguredEmail, unconfiguredSms } from "./routedNotifier.js";

const sender = (out: Outcome<void>) => {
  const calls: unknown[] = [];
  const s: EmailSender & SmsSender = { async send(m) { calls.push(m); return out; } };
  return { s, calls };
};
const msg = { channel: "email" as const, to: "a@example.com", template: "sign_in_code" as const, data: { code: "482913" } };
const mk = (email: EmailSender, emailFallback?: EmailSender, sms: SmsSender = sender(ok(undefined)).s) =>
  createRoutedNotifier({ email, ...(emailFallback ? { emailFallback } : {}), sms, render: (t, d) => renderNotification(t, d, { app: "https://app.settle.test", site: "https://settle.test" }) });

describe("routed notifier", () => {
  it("falls back to the second email sender on unknown", async () => {
    const a = sender(unknown("timeout")), b = sender(ok(undefined));
    expect((await mk(a.s, b.s).send(msg)).kind).toBe("ok");
    expect(b.calls).toEqual([expect.objectContaining({ to: "a@example.com", subject: "Your Settle code is 482 913" })]);
  });
  it("never sends a statement a second way when it may have arrived", async () => {
    const statement = { ...msg, template: "monthly_statement" as const, data: { month: "2026-10", hideAmounts: "true" } };
    const b = sender(ok(undefined));
    expect(await mk(sender(unknown("timeout")).s, b.s).send(statement)).toEqual(unknown("timeout"));
    expect(b.calls).toHaveLength(0);
    // A definite failure still goes the other way.
    expect((await mk(sender(rejected("PROVIDER_UNAVAILABLE", "x")).s, b.s).send(statement)).kind).toBe("ok");
    expect(b.calls).toHaveLength(1);
  });
  it("falls back on PROVIDER_UNAVAILABLE", async () => {
    const a = sender(rejected("PROVIDER_UNAVAILABLE", "x")), b = sender(ok(undefined));
    expect((await mk(a.s, b.s).send(msg)).kind).toBe("ok");
    expect(b.calls).toHaveLength(1);
  });
  it("does not fall back on NOTIFY_REJECTED", async () => {
    const a = sender(rejected("NOTIFY_REJECTED", "bad")), b = sender(ok(undefined));
    expect(await mk(a.s, b.s).send(msg)).toEqual(rejected("NOTIFY_REJECTED", "bad"));
    expect(b.calls).toHaveLength(0);
  });
  it("does not fall back when the primary is ok", async () => {
    const a = sender(ok(undefined)), b = sender(ok(undefined));
    await mk(a.s, b.s).send(msg);
    expect(b.calls).toHaveLength(0);
  });
  it("returns the primary's outcome as is with no fallback", async () => {
    const out = unknown("timeout");
    expect(await mk(sender(out).s).send(msg)).toEqual(out);
  });
  it("returns the fallback's outcome when both fail", async () => {
    const out = rejected("PROVIDER_UNAVAILABLE", "second");
    expect(await mk(sender(unknown("t")).s, sender(out).s).send(msg)).toEqual(out);
  });
  it("sms always goes to the sms sender", async () => {
    const e = sender(ok(undefined)), f = sender(ok(undefined)), s = sender(ok(undefined));
    await mk(e.s, f.s, s.s).send({ ...msg, channel: "sms", to: "+2348000000000" });
    expect(s.calls).toEqual([{ to: "+2348000000000", text: "Your Settle code is 482 913. It expires in 10 minutes. Don't share it with anyone.\n\n@app.settle.test #482913" }]);
    expect(e.calls.length + f.calls.length).toBe(0);
  });
  it("refuses a template that has no SMS as a definite rejection, and sends nothing", async () => {
    for (const template of ["payment_received", "request_received", "welcome"] as const) {
      const e = sender(ok(undefined)), s = sender(ok(undefined));
      const out = await mk(e.s, undefined, s.s).send({ channel: "sms", to: "+2348000000000", template, data: { amount: "5.00" } });
      expect(out).toMatchObject({ kind: "rejected", code: "NOTIFY_REJECTED" });
      expect([...s.calls, ...e.calls]).toEqual([]);
    }
  });
  it("unconfigured senders fail closed", async () => {
    expect(await unconfiguredEmail.send({ to: "a@example.com", subject: "s", text: "t", html: "h" })).toMatchObject({ kind: "rejected", code: "PROVIDER_UNAVAILABLE" });
    expect(await unconfiguredSms.send({ to: "+2348000000000", text: "t" })).toMatchObject({ kind: "rejected", code: "PROVIDER_UNAVAILABLE" });
  });
});
