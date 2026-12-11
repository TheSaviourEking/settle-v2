import { newId } from "@settle/contracts";
import type { UnitOfWork } from "@settle/ports";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CONSOLE_NOW as NOW, useConsole } from "../../testing/console.js";
import { cookieOf, freshIp, giveWallet, json, signUpUser } from "../../testing/harness.js";
import { fund } from "../../testing/money.js";
import { createAdminApp } from "../app.js";

const k = useConsole();
const { api } = k;
const DAY = 86_400_000;
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const EMAIL = "ada.secret@example.com";
const PHONE = "+2348011112222";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const body = async (res: Response): Promise<any> => res.json();
const audits = () => api.t.owner<{ action: string; admin_id: string | null; request_id: string | null; category: string | null }[]>`
  select action, admin_id, request_id, category from ops_audit where action not like 'admin:%' order by at, id`;

/** Ada, inserted directly: her email and phone, a ready wallet. */
async function seedAda(): Promise<void> {
  await api.t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada Obi', 'ready', 2)`;
  await api.t.owner`insert into contacts (kind, value, user_id) values ('email', ${EMAIL}, ${ADA}), ('phone', ${PHONE}, ${ADA})`;
}

/** A recovery that replaced Ada's email `daysAgo` days ago, still live: its snapshot is her contacts before it. */
async function liveChange(daysAgo: number): Promise<string> {
  const id = newId();
  const at = new Date(NOW.getTime() - daysAgo * DAY);
  // Through the api's uow: its keys seal the change as the admin app opens it.
  await api.composed.services.uow.run((r) =>
    r.recovery.insertContactChange({
      id, userId: ADA, attemptId: newId(), oldContacts: [{ kind: "email", value: EMAIL }, { kind: "phone", value: PHONE }], newContact: { kind: "email", value: "thief@new.example" },
      notMeTokenSha256: createHash("sha256").update(id).digest("hex"), notMeExpiresAt: new Date(at.getTime() + 30 * DAY), holdUntil: new Date(at.getTime() + DAY), createdAt: at,
    }),
  );
  await api.t.owner`update contacts set value = 'thief@new.example' where user_id = ${ADA} and kind = 'email'`;
  return id;
}

describe("console user actions", () => {
  it("freeze stops a confirm and still lets the user sign in", async () => {
    const ada = await signUpUser(api, "ada");
    await giveWallet(api, ada.userId);
    await fund(api, ada.userId, "100");
    const [bank] = await api.t.owner<{ id: string }[]>`select id from bank_accounts where user_id = ${ada.userId}`;
    const quote = await json(await api.call("POST", "/v1/cashout/quotes", { cookie: ada.token, json: { amountUsd: "50000000", bankAccountId: bank?.id } }));
    expect((await api.call("POST", "/v1/step-up/code", { cookie: ada.token, json: { purpose: "cash_out", subjectId: quote["id"] } })).status).toBe(200);
    const code = await api.composed.services.fakes?.notifier.lastCode(ada.email);

    const ops = await k.signedIn("operations");
    const frozen = await k.call("POST", "/v1/users/ada/freeze", ops.token, { reason: "Suspicious logins" });
    expect(frozen.status).toBe(200);

    const confirm = await api.call("POST", "/v1/cashouts", { cookie: ada.token, json: { quoteId: quote["id"], code } });
    expect(confirm.status).toBe(423);
    expect((await json(confirm))["error"]).toMatchObject({ code: "ACCOUNT_FROZEN" });
    expect(await api.t.owner`select 1 from payouts`).toHaveLength(0);
    expect(await json(await api.call("GET", "/v1/me", { cookie: ada.token }))).toMatchObject({ frozen: true });
    // Signing in again still works.
    const ip = freshIp();
    expect((await api.call("POST", "/v1/auth/code", { json: { contact: ada.email }, ip })).status).toBe(200);
    const signIn = await api.call("POST", "/v1/auth/verify", { json: { contact: ada.email, code: await api.composed.services.fakes?.notifier.lastCode(ada.email) }, ip });
    expect(await json(signIn)).toEqual({ kind: "session" });
    expect(cookieOf(signIn)).toBeTruthy();
  });

  it("unfreeze through the console runs the chain check and refuses a live chain with its lines", async () => {
    await seedAda();
    const change = await liveChange(3);
    await api.t.owner`update users set frozen_at = ${NOW} where id = ${ADA}`;
    await api.t.uow.run((r) => r.compliance.openCase({ id: newId(), userId: ADA, kind: "not_me", subjectId: change, openedAt: NOW }));
    const ops = await k.signedIn("operations");
    const res = await k.call("POST", "/v1/users/ada/unfreeze", ops.token, { reason: "Called the owner" });
    expect(res.status).toBe(409);
    const text = await res.clone().text();
    expect(text).not.toContain("thief@new.example");
    expect(text).not.toContain(EMAIL);
    const error = (await body(res)).error;
    expect(error.code).toBe("UNFREEZE_REFUSED");
    const lines = (error.detail.lines as string).split("\n");
    expect(lines[0]).toMatch(/still carries a contact a recovery installed/);
    expect(lines[1]).toContain(`change ${change}`);
    expect(lines[1]).toContain("t···@new.example");
    expect((await api.t.owner<{ frozen_at: Date | null }[]>`select frozen_at from users where id = ${ADA}`)[0]?.frozen_at).toEqual(NOW);
    // The refusal opened her changes: that read is audited, as the admin.
    expect(await audits()).toEqual([{ action: "unfreeze:read-contacts", admin_id: ops.id, request_id: expect.any(String), category: "PII" }]);
    // A user who is not frozen is NOT_FROZEN.
    await api.t.owner`update users set frozen_at = null where id = ${ADA}`;
    expect((await body(await k.call("POST", "/v1/users/ada/unfreeze", ops.token, { reason: "Called the owner" }))).error.code).toBe("NOT_FROZEN");
  });

  it("only an owner may confirm contacts", async () => {
    await seedAda();
    await api.t.owner`update users set frozen_at = ${NOW} where id = ${ADA}`;
    const ops = await k.signedIn("operations");
    const refused = await k.call("POST", "/v1/users/ada/confirm-contacts", ops.token, { keep: "current", reason: "Called the owner" });
    expect(refused.status).toBe(403);
    expect((await body(refused)).error).toMatchObject({ code: "ADMIN_FORBIDDEN", detail: { permission: "contacts.confirm" } });
    const owner = await k.signedIn("owner");
    const done = await k.call("POST", "/v1/users/ada/confirm-contacts", owner.token, { keep: "current", reason: "Called the owner" });
    expect(done.status).toBe(200);
    expect(await body(done)).toEqual({ revoked: 0, undone: 0, ended: 0 });
    expect((await audits()).map((a) => [a.action, a.admin_id])).toEqual([["contacts:confirm", owner.id], ["unfreeze", owner.id]]);
  });

  it("confirm contacts with a snapshot contact now taken is CONTACT_IN_USE", async () => {
    await seedAda();
    const change = await liveChange(5);
    await api.t.owner`insert into users (id, username, display_name) values (${newId()}, 'bob', 'Bob')`;
    await api.t.owner`insert into contacts (kind, value, user_id) select 'email', ${EMAIL}, id from users where username = 'bob'`;
    await api.t.owner`update users set frozen_at = ${NOW} where id = ${ADA}`;
    await api.t.uow.run((r) => r.compliance.openCase({ id: newId(), userId: ADA, kind: "not_me", subjectId: change, openedAt: NOW }));
    const owner = await k.signedIn("owner");
    const res = await k.call("POST", "/v1/users/ada/confirm-contacts", owner.token, { keep: { snapshotOf: change }, reason: "Called the owner" });
    expect(res.status).toBe(409);
    expect((await body(res)).error.code).toBe("CONTACT_IN_USE");
    expect((await audits()).map((a) => a.action)).toEqual(["unfreeze:read-contacts"]);
  });

  it("reveal writes its audit row before answering, and a failed audit reveals nothing", async () => {
    await seedAda();
    const support = await k.signedIn("support");
    const res = await k.call("POST", "/v1/users/ada/reveal", support.token, { field: "email", reason: "Customer asked on a call" });
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ value: EMAIL });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await audits()).toEqual([{ action: "pii:reveal:email", admin_id: support.id, request_id: expect.any(String), category: "PII" }]);
    expect(JSON.stringify(k.logged)).not.toContain(EMAIL);

    // The same app, its audit writes failing.
    const uow: UnitOfWork = {
      run: (fn) => k.admin.services.uow.run((r) => fn({ ...r, compliance: { ...r.compliance, audit: async () => Promise.reject(new Error("audit down")) } })),
    };
    const broken = createAdminApp({ ...k.admin.services, uow, log: () => {} });
    const failed = await broken.request("/v1/users/ada/reveal", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://admin.settle.test", "x-settle-admin": "1", cookie: `__Host-settle_admin=${support.token}`, "x-forwarded-for": "203.0.113.9" },
      body: JSON.stringify({ field: "phone", reason: "Customer asked on a call" }),
    });
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain(PHONE);
    expect(await audits()).toHaveLength(1);
  });

  it("the 21st reveal in an hour is RATE_LIMITED", async () => {
    await seedAda();
    const support = await k.signedIn("support");
    for (let i = 0; i < 20; i++) expect((await k.call("POST", "/v1/users/ada/reveal", support.token, { field: "phone", reason: "Call" })).status).toBe(200);
    const res = await k.call("POST", "/v1/users/ada/reveal", support.token, { field: "phone", reason: "Call" });
    expect(res.status).toBe(429);
    const text = await res.text();
    expect(JSON.parse(text).error.code).toBe("RATE_LIMITED");
    expect(text).not.toContain(PHONE);
    expect(await audits()).toHaveLength(20);
  });

  it("unlock-codes lets a locked-out contact request a code at once, and ends a recovery lockout", async () => {
    await seedAda();
    const ask = () => api.call("POST", "/v1/auth/code", { json: { contact: EMAIL }, ip: freshIp() });
    for (let i = 0; i < 3; i++) expect((await ask()).status).toBe(200);
    expect((await ask()).status).toBe(429);
    // A recovery of hers out of code requests too.
    const attempt = newId();
    await api.t.adminUow.run(async (r) => {
      await r.recovery.insertAttempt({ id: attempt, tokenSha256: "e".repeat(64), expiresAt: new Date(NOW.getTime() + 1_800_000), createdAt: NOW });
      await r.recovery.advanceAttempt(attempt, "bank", { step: "identity", userId: ADA });
    });
    const at = new Date(NOW.getTime() - 60_000);
    await api.t.owner`insert into rate_events (bucket, at) values (${`recovery:code:${attempt}`}, ${at}), (${`recovery:code:${attempt}`}, ${at}), (${`recovery:code:${attempt}`}, ${at})`;
    const support = await k.signedIn("support");
    expect((await body(await k.call("GET", "/v1/users/ada", support.token))).codeLockout).toBe(true);

    const res = await k.call("POST", "/v1/users/ada/unlock-codes", support.token, { reason: "Locked out, called in" });
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ cleared: 6 });
    expect((await ask()).status).toBe(200);
    const view = await body(await k.call("GET", "/v1/users/ada", support.token));
    expect(view.codeLockout).toBe(false);
    expect(view.actions).not.toContain("codes.unlock");
    expect((await audits()).map((a) => a.action)).toEqual(["codes:unlock"]);
  });

  it("reprovision on a ready wallet is refused", async () => {
    await seedAda();
    const support = await k.signedIn("support");
    const res = await k.call("POST", "/v1/users/ada/reprovision", support.token, { reason: "Wallet stuck" });
    expect(res.status).toBe(409);
    expect((await body(res)).error.code).toBe("CONFLICT");
    expect(await api.t.owner`select 1 from outbox`).toHaveLength(0);
    expect(await audits()).toHaveLength(0);
  });

  it("a note needs no sudo; read-only can add none", async () => {
    await seedAda();
    const support = await k.signedIn("support");
    k.clock.advance(6 * 60_000);
    const res = await k.call("POST", "/v1/users/ada/notes", support.token, { text: "Asked about a late payout" });
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ id: expect.any(String) });
    expect((await body(await k.call("POST", "/v1/users/ada/freeze", support.token, { reason: "x" }))).error.code).toBe("ADMIN_FORBIDDEN");
    expect((await body(await k.call("POST", "/v1/users/ada/notes", support.token, { text: "wrote to ada@example.com" }))).error.code).toBe("ADMIN_REASON_PII");
    const ro = await k.signedIn("read_only");
    expect((await k.call("POST", "/v1/users/ada/notes", ro.token, { text: "Hello" })).status).toBe(403);
    expect((await body(await k.call("GET", "/v1/users/ada", support.token))).notes).toEqual([expect.objectContaining({ text: "Asked about a late payout", admin: "The support" })]);
  });
});
