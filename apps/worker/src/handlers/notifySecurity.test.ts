import { newId, renderNotification } from "@settle/contracts";
import type { OutboxMessage } from "@settle/persistence";
import type { ContactRef } from "@settle/ports";
import { createHash, createHmac } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { EMAIL, NOT_ME_SECRET, seedUser, useWorker } from "../testing/harness.js";
import { notifySecurity } from "./notifySecurity.js";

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
      const r = renderNotification(m.template, m.data);
      expect(r.subject).toBe("A new address was added to your Settle account");
      expect(`${r.text} ${r.sms}`).toContain("10:00 on 21 Nov 2026, Lagos time");
      expect(`${r.text} ${r.html} ${r.sms}`).not.toContain(ADDRESS);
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
      const r = renderNotification(m.template, m.data);
      expect(r.text).toContain(`https://settleme.cash/not-me?t=${token}`);
      expect(r.sms).toContain(`settleme.cash/not-me?t=${token}`);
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
});
