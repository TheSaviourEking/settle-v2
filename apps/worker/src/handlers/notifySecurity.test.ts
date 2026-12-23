import { newId, renderNotification, smsLength } from "@settle/contracts";
import type { OutboxMessage } from "@settle/persistence";
import type { ContactRef } from "@settle/ports";
import { createHash, createHmac } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { runOutboxOnce } from "../loops/outbox.js";
import { EMAIL, enqueue, NOT_ME_SECRET, outboxRows, seedUser, useWorker } from "../testing/harness.js";
import { notifySecurity, SECURITY_RECOVERY_MAX_ATTEMPTS } from "./notifySecurity.js";

const ORIGINS = { app: "https://app.settle.test", site: "https://settle.test" };

const h = useWorker();
const PHONE = "+2348030000000";
const ADDRESS = "0x12cdef0000000000000000000000000000aaab34";
const NOW = new Date("2026-11-20T09:00:00Z");
const msg = (payload: unknown): OutboxMessage => ({ id: newId(), topic: "notify.security", key: "k", payload, attempts: 0 });

async function savedAddress(userId: string, label: string | null = "Cold store"): Promise<string> {
  const id = newId();
  await h.deps().uow.run(async (r) => {
    await r.withdrawAddresses.insertPending({ id, userId, chain: "base", address: ADDRESS, label, screenedAt: NOW, createdAt: NOW });
    await r.withdrawAddresses.activate(userId, id, NOW, new Date(NOW.getTime() + 86_400_000));
  });
  return id;
}

describe("notify.security", () => {
  it("withdraw_address_added still sends as before: by email and by SMS, with the label and a shortened address only", async () => {
    const userId = await seedUser(h);
    await h.deps().uow.run((r) => r.accounts.insertContact({ userId, contact: { kind: "phone", value: PHONE } }));
    const addressId = await savedAddress(userId);
    h.logs.length = 0;
    for (const channel of ["email", "sms"]) {
      expect(await notifySecurity(h.deps(), msg({ template: "withdraw_address_added", userId, addressId, channel }))).toEqual({ do: "complete" });
    }
    const sent = (await h.notifier.sent()).filter((m) => m.template === "withdraw_address_added");
    expect(sent.map((m) => [m.channel, m.to])).toEqual([
      ["email", EMAIL],
      ["sms", PHONE],
    ]);
    for (const m of sent) {
      expect(m.data).toEqual({ label: "Cold store", address: "0x12…ab34", usableFrom: "2026-11-21T09:00:00.000Z" });
      const r = renderNotification(m.template, m.data, ORIGINS);
      expect(r.subject).toBe("A new address was added to your Settle account");
      expect(`${r.text} ${r.sms}`).toContain("10:00 on 21 Nov 2026, Lagos time");
      expect(`${r.text} ${r.html} ${r.sms}`).not.toContain(ADDRESS);
      expect(r.text).toContain("Cold store");
      expect(r.sms).not.toContain("Cold store");
    }
    expect(JSON.stringify(h.logs)).not.toContain(ADDRESS);
  });

  it("a channel the person has no contact for completes without sending", async () => {
    const userId = await seedUser(h);
    const addressId = await savedAddress(userId);
    const before = (await h.notifier.sent()).length;
    expect(await notifySecurity(h.deps(), msg({ template: "withdraw_address_added", userId, addressId, channel: "sms" }))).toEqual({ do: "complete" });
    expect((await h.notifier.sent()).length).toBe(before);
  });

  it("a malformed payload or an unknown address is dead-lettered at once; an unknown notifier outcome is retried", async () => {
    expect(await notifySecurity(h.deps(), msg({ template: "party", userId: newId(), addressId: newId(), channel: "email" }))).toMatchObject({ do: "fail", maxAttempts: 1 });
    expect(await notifySecurity(h.deps(), msg({ template: "withdraw_address_added", userId: newId(), addressId: newId(), channel: "pigeon" }))).toMatchObject({ do: "fail", maxAttempts: 1 });
    const userId = await seedUser(h);
    expect(await notifySecurity(h.deps(), msg({ template: "withdraw_address_added", userId, addressId: newId(), channel: "email" }))).toMatchObject({ do: "fail", maxAttempts: 1 });
    const addressId = await savedAddress(userId);
    const unsure = h.deps({ notifier: { send: async () => ({ kind: "unknown", evidence: "timeout" }) } });
    expect(await notifySecurity(unsure, msg({ template: "withdraw_address_added", userId, addressId, channel: "email" }))).toMatchObject({ do: "fail", maxAttempts: 5 });
  });
});

const NEW_EMAIL = "taker@example.net";
const CHANGED_AT = new Date("2026-12-08T13:32:00Z");
const HOLD_UNTIL = new Date("2026-12-09T13:32:00Z");
const tokenOf = (changeId: string): string => createHmac("sha256", NOT_ME_SECRET).update(changeId).digest("base64url");

/** A completed recovery as Task 8 leaves it: the change row, and the user's email replaced by the new one. */
async function seedChange(userId: string, oldContacts: ContactRef[], newContact: ContactRef, at = CHANGED_AT): Promise<string> {
  const id = newId();
  await h.deps().uow.run(async (r) => {
    await r.recovery.insertContactChange({
      id,
      userId,
      attemptId: newId(),
      oldContacts,
      newContact,
      notMeTokenSha256: createHash("sha256").update(tokenOf(id)).digest("hex"),
      notMeExpiresAt: new Date(at.getTime() + 30 * 86_400_000),
      holdUntil: new Date(at.getTime() + 86_400_000),
      createdAt: at,
    });
    await r.accounts.replaceContact(userId, newContact.kind, newContact.value);
  });
  return id;
}

const security = (template: string, changeId: string, channel: string) => msg({ template, changeId, channel });

/** The fake notifier's outbox outlives each test: only what was sent after `mark()` counts. */
let seen = 0;
const sentOf = async (template: string) => (await h.notifier.sent()).slice(seen).filter((m) => m.template === template);

describe("notify.security for recovery", () => {
  beforeEach(async () => {
    seen = (await h.notifier.sent()).length;
  });
  it("contact_changed reaches the old contacts with a token link in email and SMS", async () => {
    const userId = await seedUser(h);
    await h.deps().uow.run((r) => r.accounts.insertContact({ userId, contact: { kind: "phone", value: PHONE } }));
    const changeId = await seedChange(userId, [{ kind: "email", value: EMAIL }, { kind: "phone", value: PHONE }], { kind: "email", value: NEW_EMAIL });
    h.logs.length = 0;
    for (const channel of ["email", "sms"]) {
      expect(await notifySecurity(h.deps(), security("contact_changed", changeId, channel))).toEqual({ do: "complete" });
    }
    const sent = await sentOf("contact_changed");
    // The old contacts, from the change's snapshot: the account's own email is now the new one.
    expect(sent.map((m) => [m.channel, m.to])).toEqual([
      ["email", EMAIL],
      ["sms", PHONE],
    ]);
    const token = tokenOf(changeId);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    for (const m of sent) {
      expect(m.data).toEqual({ token, changedAt: CHANGED_AT.toISOString(), until: HOLD_UNTIL.toISOString(), what: "email", masked: "t···@example.net" });
      const r = renderNotification(m.template, m.data, ORIGINS);
      expect(r.text).toContain(`https://app.settle.test/not-me?t=${token}`);
      expect(r.sms).toContain(`app.settle.test/not-me?t=${token}`);
      for (const host of ["app.settleme.cash", "v2-staging-app.settleme.cash"]) {
        const { sms } = renderNotification(m.template, m.data, { app: `https://${host}`, site: "https://settleme.cash" });
        expect(sms.endsWith(`${host}/not-me?t=${token}`)).toBe(true);
        expect(smsLength(sms)).toBeLessThanOrEqual(306);
      }
      expect(`${r.text} ${r.html} ${r.sms}`).not.toContain(NEW_EMAIL);
    }
    const logged = JSON.stringify(h.logs);
    for (const secret of [token, EMAIL, PHONE, NEW_EMAIL, NOT_ME_SECRET]) expect(logged).not.toContain(secret);
  });

  it("a phone change names the phone number and masks all but its last digits", async () => {
    const userId = await seedUser(h);
    const changeId = await seedChange(userId, [{ kind: "email", value: EMAIL }], { kind: "phone", value: "+2348031112233" });
    await notifySecurity(h.deps(), security("contact_changed", changeId, "email"));
    const [m] = await sentOf("contact_changed");
    expect(m?.data).toMatchObject({ what: "phone number", masked: "···2233" });
  });

  it("recovery_complete reaches the new contact", async () => {
    const userId = await seedUser(h);
    const changeId = await seedChange(userId, [{ kind: "email", value: EMAIL }, { kind: "phone", value: PHONE }], { kind: "email", value: NEW_EMAIL });
    // The account's email has moved on since: the notice still goes to the change's new contact, never to whatever is current.
    await h.deps().uow.run((r) => r.accounts.replaceContact(userId, "email", "later@example.org"));
    for (const channel of ["email", "sms"]) {
      expect(await notifySecurity(h.deps(), security("recovery_complete", changeId, channel))).toEqual({ do: "complete" });
    }
    const sent = await sentOf("recovery_complete");
    // The new contact is an email: the SMS has no one to go to (the old phone is not the person recovering).
    expect(sent.map((m) => [m.channel, m.to])).toEqual([["email", NEW_EMAIL]]);
  });

  it("account_frozen reaches the pressed change's old contacts", async () => {
    const userId = await seedUser(h);
    const older = await seedChange(userId, [{ kind: "email", value: EMAIL }], { kind: "email", value: NEW_EMAIL }, CHANGED_AT);
    await seedChange(userId, [{ kind: "email", value: NEW_EMAIL }], { kind: "email", value: "third@example.org" }, new Date(CHANGED_AT.getTime() + 3_600_000));
    for (const channel of ["email", "sms"]) {
      expect(await notifySecurity(h.deps(), security("account_frozen", older, channel))).toEqual({ do: "complete" });
    }
    const sent = await sentOf("account_frozen");
    expect(sent.map((m) => [m.channel, m.to])).toEqual([["email", EMAIL]]);
  });

  it("without the not-me secret, contact_changed is never sent without its link", async () => {
    const userId = await seedUser(h);
    const changeId = await seedChange(userId, [{ kind: "email", value: EMAIL }], { kind: "email", value: NEW_EMAIL });
    const action = await notifySecurity(h.deps({ notMeTokenSecret: undefined }), security("contact_changed", changeId, "email"));
    expect(action).toMatchObject({ do: "fail" });
    expect(await sentOf("contact_changed")).toEqual([]);
    // The other recovery notices carry no link and still go.
    expect(await notifySecurity(h.deps({ notMeTokenSecret: undefined }), security("recovery_complete", changeId, "email"))).toEqual({ do: "complete" });
  });

  it("a malformed recovery payload or an unknown change is dead-lettered at once", async () => {
    for (const bad of [
      { template: "contact_changed", changeId: "nope", channel: "email" },
      { template: "contact_changed", changeId: newId(), channel: "pigeon" },
      { template: "account_frozen", changeId: newId() },
      // Ids only: a recovery notice never carries a user id, a contact or a token.
      { template: "recovery_complete", userId: newId(), addressId: newId(), channel: "email" },
    ]) {
      expect(await notifySecurity(h.deps(), msg(bad)), JSON.stringify(bad)).toMatchObject({ do: "fail", maxAttempts: 1 });
    }
    expect(await notifySecurity(h.deps(), security("contact_changed", newId(), "email"))).toMatchObject({ do: "fail", maxAttempts: 1 });
  });

  it("every snapshot contact of the channel's kind is reached", async () => {
    const userId = await seedUser(h);
    const changeId = await seedChange(userId, [{ kind: "email", value: EMAIL }, { kind: "email", value: "second@example.com" }], { kind: "email", value: NEW_EMAIL });
    expect(await notifySecurity(h.deps(), security("contact_changed", changeId, "email"))).toEqual({ do: "complete" });
    expect((await sentOf("contact_changed")).map((m) => m.to)).toEqual([EMAIL, "second@example.com"]);
  });
});

describe("notify.security retries and alerts", () => {
  const alerts: Array<{ message: string; context: Record<string, unknown> | undefined }> = [];
  const reporter = { capture: (e: unknown, context?: Record<string, unknown>) => void alerts.push({ message: (e as Error).message, context }), message: () => {} };
  const unsure = { send: async () => ({ kind: "unknown" as const, evidence: "timeout" }) };
  beforeEach(async () => {
    seen = (await h.notifier.sent()).length;
  });

  async function queued(template: string): Promise<string> {
    alerts.length = 0;
    const userId = await seedUser(h);
    const changeId = await seedChange(userId, [{ kind: "email", value: EMAIL }], { kind: "email", value: NEW_EMAIL });
    await h.t.owner`delete from outbox`;
    await enqueue(h, "notify.security", `${template}:${changeId}:email`, { template, changeId, channel: "email" });
    return changeId;
  }

  it("a contact_changed that keeps failing is retried past the 5th attempt, for hours, and alerts with ids only when it dies", async () => {
    expect(SECURITY_RECOVERY_MAX_ATTEMPTS).toBeGreaterThanOrEqual(20);
    const changeId = await queued("contact_changed");
    const deps = h.deps({ notifier: unsure, reporter });
    await h.t.owner`update outbox set attempts = 5`;
    await runOutboxOnce(deps);
    expect((await outboxRows(h))[0]).toMatchObject({ status: "pending", attempts: 6 });
    await h.t.owner`update outbox set attempts = ${SECURITY_RECOVERY_MAX_ATTEMPTS - 1}, available_at = now()`;
    await runOutboxOnce(deps);
    expect((await outboxRows(h))[0]).toMatchObject({ status: "dead", attempts: SECURITY_RECOVERY_MAX_ATTEMPTS });
    expect(alerts).toEqual([{ message: "security notice dead-lettered", context: { topic: "notify.security", template: "contact_changed", changeId } }]);
    const text = JSON.stringify(alerts);
    for (const secret of [EMAIL, NEW_EMAIL, tokenOf(changeId)]) expect(text).not.toContain(secret);
  });

  it("a handler that throws on a recovery notice also gets the long budget", async () => {
    await queued("account_frozen");
    const boom = { send: async () => Promise.reject(new Error("smtp down")) };
    await h.t.owner`update outbox set attempts = 5`;
    await runOutboxOnce(h.deps({ notifier: boom, reporter }));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "pending", attempts: 6 });
  });

  it("the missing-secret branch is retried, and alerts when it dies", async () => {
    const changeId = await queued("contact_changed");
    const deps = h.deps({ notMeTokenSecret: undefined, reporter });
    await runOutboxOnce(deps);
    expect((await outboxRows(h))[0]).toMatchObject({ status: "pending", attempts: 1 });
    await h.t.owner`update outbox set attempts = ${SECURITY_RECOVERY_MAX_ATTEMPTS - 1}, available_at = now()`;
    await runOutboxOnce(deps);
    expect((await outboxRows(h))[0]).toMatchObject({ status: "dead" });
    expect(alerts.map((a) => a.context)).toEqual([{ topic: "notify.security", template: "contact_changed", changeId }]);
    expect(await sentOf("contact_changed")).toEqual([]);
  });

  it("a token made with another secret than the change's is never sent: logged by change id and reported", async () => {
    const changeId = await queued("contact_changed");
    h.logs.length = 0;
    const other = "another-not-me-secret-0123456789abcdef";
    const action = await notifySecurity(h.deps({ notMeTokenSecret: other, reporter }), security("contact_changed", changeId, "email"));
    expect(action).toMatchObject({ do: "fail", maxAttempts: SECURITY_RECOVERY_MAX_ATTEMPTS });
    expect(await sentOf("contact_changed")).toEqual([]);
    expect(alerts).toEqual([{ message: "not-me token does not match its change", context: { topic: "notify.security", changeId } }]);
    expect(h.logs.filter((l) => l.event === "recovery.notice_token_mismatch")).toEqual([{ event: "recovery.notice_token_mismatch", changeId }]);
    const text = JSON.stringify([alerts, h.logs]);
    const wrong = createHmac("sha256", other).update(changeId).digest("base64url");
    for (const secret of [EMAIL, NEW_EMAIL, tokenOf(changeId), wrong, other]) expect(text).not.toContain(secret);
    // The right secret still sends it.
    expect(await notifySecurity(h.deps({ reporter }), security("contact_changed", changeId, "email"))).toEqual({ do: "complete" });
  });

  it("withdraw_address_added keeps its budget of 5 and raises no alert", async () => {
    alerts.length = 0;
    const userId = await seedUser(h);
    const addressId = await savedAddress(userId);
    await h.t.owner`delete from outbox`;
    await enqueue(h, "notify.security", `withdraw_address_added:${addressId}:email`, { template: "withdraw_address_added", userId, addressId, channel: "email" });
    await h.t.owner`update outbox set attempts = 4`;
    await runOutboxOnce(h.deps({ notifier: unsure, reporter }));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "dead", attempts: 5 });
    expect(alerts).toEqual([]);
  });
});

describe("notify.security for a new sign-in", () => {
  const SESSION_AT = new Date("2026-12-22T20:40:00Z");
  const UA = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 secret-ua-marker";
  const deviceTokenOf = (sessionId: string): string => createHmac("sha256", NOT_ME_SECRET).update(`device:${sessionId}`).digest("base64url");
  const signIn = (sessionId: string, channel = "email") => msg({ template: "new_sign_in", sessionId, channel });

  beforeEach(async () => {
    seen = (await h.notifier.sent()).length;
  });

  /** A session as a sign-in from a new device leaves it: the hash of its link's token, never the token. */
  async function announced(userId: string): Promise<string> {
    const sessionId = newId();
    const hash = createHash("sha256").update(deviceTokenOf(sessionId)).digest("hex");
    await h.t.owner`insert into sessions (id, user_id, token_sha256, user_agent, created_at, expires_at, not_me_sha256)
      values (${sessionId}, ${userId}, ${sessionId}, ${UA}, ${SESSION_AT}, ${new Date(SESSION_AT.getTime() + 86_400_000)}, ${hash})`;
    return sessionId;
  }

  it("emails the account the device, the time and the link, and logs neither the token nor the browser's words", async () => {
    const userId = await seedUser(h);
    const sessionId = await announced(userId);
    h.logs.length = 0;
    expect(await notifySecurity(h.deps(), signIn(sessionId))).toEqual({ do: "complete" });
    const [m] = await sentOf("new_sign_in");
    const token = deviceTokenOf(sessionId);
    expect([m?.channel, m?.to]).toEqual(["email", EMAIL]);
    expect(m?.data).toEqual({ device: "Chrome on Android", at: SESSION_AT.toISOString(), token });
    const r = renderNotification("new_sign_in", m?.data ?? {}, ORIGINS);
    expect(r.subject).toBe("New sign-in to Settle on Chrome on Android");
    expect(r.text).toContain(`https://app.settle.test/not-me/device?t=${token}`);
    expect(`${r.subject} ${r.text} ${r.html}`).not.toContain("secret-ua-marker");
    const logged = JSON.stringify(h.logs);
    for (const secret of [token, EMAIL, "secret-ua-marker"]) expect(logged).not.toContain(secret);
  });

  it("someone with no email is not emailed", async () => {
    const userId = await seedUser(h, { contact: { kind: "phone", value: PHONE } });
    expect(await notifySecurity(h.deps(), signIn(await announced(userId)))).toEqual({ do: "complete" });
    expect(await sentOf("new_sign_in")).toEqual([]);
  });

  it("is never sent without a link that works, and is retried for hours", async () => {
    const userId = await seedUser(h);
    const sessionId = await announced(userId);
    h.logs.length = 0;
    for (const notMeTokenSecret of [undefined, "another-secret-0123456789abcdefgh"]) {
      expect(await notifySecurity(h.deps({ notMeTokenSecret }), signIn(sessionId))).toMatchObject({ do: "fail", maxAttempts: SECURITY_RECOVERY_MAX_ATTEMPTS });
    }
    expect(await sentOf("new_sign_in")).toEqual([]);
    expect(JSON.stringify(h.logs)).not.toContain(deviceTokenOf(sessionId));
  });

  it("a malformed payload or an unknown session is dead-lettered at once", async () => {
    for (const bad of [signIn("nope"), signIn(newId(), "sms"), signIn(newId())]) {
      expect(await notifySecurity(h.deps(), bad)).toMatchObject({ do: "fail", maxAttempts: 1 });
    }
  });
});

describe("notify.security: account_unfrozen", () => {
  const AT = new Date("2026-12-08T10:00:00Z");
  const payload = (userId: string, unfrozenAt = AT) => ({ template: "account_unfrozen", userId, unfrozenAt: unfrozenAt.toISOString() });
  const sentFor = async () => (await h.notifier.sent()).filter((m) => m.template === "account_unfrozen");
  const at = (now: Date) => h.deps({ clock: { now: () => now } });
  const later = (ms: number) => new Date(AT.getTime() + ms);

  it("tells the person, by email, that money can leave again, and nothing else", async () => {
    const userId = await seedUser(h);
    await h.deps().uow.run((r) => r.accounts.insertContact({ userId, contact: { kind: "phone", value: PHONE } }));
    const before = (await sentFor()).length;
    expect(await notifySecurity(at(AT), msg(payload(userId)))).toEqual({ do: "complete" });
    expect((await sentFor()).slice(before).map((m) => [m.channel, m.to, m.data])).toEqual([["email", EMAIL, {}]]);
    const r = renderNotification("account_unfrozen", {}, ORIGINS);
    expect(r.subject).toBe("Money can leave your account again");
    expect(r.text).toContain("We've finished checking your account. You can cash out, send and withdraw again.");
    expect(r.sms).toBe("Settle: we've finished checking your account. You can cash out, send and withdraw again.");
    expect(smsLength(r.sms)).toBeLessThanOrEqual(160);
  });

  it("goes by SMS to someone whose account has only a phone by then", async () => {
    const userId = await seedUser(h, { contact: { kind: "phone", value: PHONE } });
    const before = (await sentFor()).length;
    expect(await notifySecurity(at(AT), msg(payload(userId)))).toEqual({ do: "complete" });
    expect((await sentFor()).slice(before).map((m) => [m.channel, m.to])).toEqual([["sms", PHONE]]);
  });

  it("waits for the end of a hold still running, however long, with no attempt counted", async () => {
    const userId = await seedUser(h);
    await h.deps().uow.run((r) => r.accounts.extendMoneyOutLock(userId, later(3 * 86_400_000)));
    const before = (await sentFor()).length;
    // The outbox defers a day at most: it looks again and waits on.
    expect(await notifySecurity(at(AT), msg(payload(userId)))).toEqual({ do: "defer", delayMs: 86_400_000 });
    expect(await notifySecurity(at(later(3 * 86_400_000 - 5_000)), msg(payload(userId)))).toEqual({ do: "defer", delayMs: 5_000 });
    expect((await sentFor()).length).toBe(before);
    expect(await notifySecurity(at(later(3 * 86_400_000)), msg(payload(userId)))).toEqual({ do: "complete" });
    expect((await sentFor()).length).toBe(before + 1);
  });

  it("sends nothing if the account is frozen again, or was unfrozen again since", async () => {
    const userId = await seedUser(h);
    const before = (await sentFor()).length;
    h.logs.length = 0;
    await h.t.owner`insert into ops_audit (id, at, actor, action, subject_id, note) values (${newId()}, ${later(1000).toISOString()}, 'ops-cli:x', 'unfreeze', ${userId}, 'n')`;
    expect(await notifySecurity(at(later(2000)), msg(payload(userId)))).toEqual({ do: "complete" });
    await h.t.owner`update users set frozen_at = now() where id = ${userId}`;
    expect(await notifySecurity(at(later(2000)), msg(payload(userId, later(1000))))).toEqual({ do: "complete" });
    expect((await sentFor()).length).toBe(before);
    expect(h.logs.filter((l) => l.event === "outbox.notify_skipped").map((l) => l["reason"])).toEqual(["superseded", "held_again"]);
  });

  it("a malformed payload or an unknown person is dead-lettered at once", async () => {
    for (const bad of [{ ...payload("nope") }, { ...payload(newId()), unfrozenAt: "soon" }, payload(newId())]) {
      expect(await notifySecurity(at(AT), msg(bad))).toMatchObject({ do: "fail", maxAttempts: 1 });
    }
  });

  it("is retried like the other recovery notices", async () => {
    const userId = await seedUser(h);
    const unsure = h.deps({ notifier: { send: async () => ({ kind: "unknown", evidence: "timeout" }) } });
    expect(await notifySecurity(unsure, msg(payload(userId)))).toMatchObject({ do: "fail", maxAttempts: SECURITY_RECOVERY_MAX_ATTEMPTS });
  });
});
