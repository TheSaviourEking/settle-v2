import { newId, ok, rejected, unknown, type AdminRole } from "@settle/contracts";
import { createFakeNotifier, createFakePasskeys, fakePasskey, FixedClock, type Sent } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { Logger, Notifier, RandomSource } from "@settle/ports";
import { createHash, randomBytes, randomInt } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ADMIN_SESSION, finishJoin, finishSignIn, resolveAdmin, startJoin, startSignIn, type AdminAuthDeps, type AdminCaller } from "./auth.js";
import { changeRole, disable, invite, inviteFromCli, type TeamDeps } from "./team.js";

const t = useTestDb();
const NOW = new Date("2026-12-10T10:00:00Z");
const ORIGIN = "https://admin.settle.test";
const random: RandomSource = { bytes: (n) => new Uint8Array(randomBytes(n)), digits: (n) => Array.from({ length: n }, () => randomInt(10)).join("") };
const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => quiet };
const passkeys = createFakePasskeys();
let clock: FixedClock;
let notifier: Notifier & { sent(): Promise<Sent[]> };
const auth = (): AdminAuthDeps => ({ uow: t.adminUow, clock, random, passkeys, log: quiet, rp: { id: "admin.settle.test", origin: ORIGIN } });
const team = (n: Notifier = notifier): TeamDeps => ({ uow: t.adminUow, clock, random, notifier: n, adminOrigin: ORIGIN });
const sha = (s: string) => createHash("sha256").update(s).digest();

async function seedAdmin(email: string, name: string, role: AdminRole, cred: string): Promise<string> {
  const id = newId();
  const reg = await passkeys.verifyRegistration({ response: fakePasskey(cred), challenge: "x", origin: ORIGIN, rpId: "admin.settle.test" });
  if (reg.kind !== "ok") throw new Error("seed");
  await t.adminUow.run(async (r) => {
    await r.admin.insertAdmin({ id, email, name, role, status: "active", invitedBy: null, createdAt: NOW });
    await r.admin.insertPasskey({ id: newId(), adminId: id, credentialId: cred, publicKey: reg.value.publicKey, signCount: 0, transports: [], attachment: "cross-platform", name: "Key", createdAt: NOW });
  });
  return id;
}

async function signIn(cred: string): Promise<{ token: string; a: AdminCaller }> {
  const { challengeId } = await startSignIn(auth());
  const r = await finishSignIn(auth(), { challengeId, response: fakePasskey(cred), userAgent: "Safari" });
  if (r.kind !== "ok") throw new Error("sign-in");
  const a = await resolveAdmin(auth(), r.value.token, clock.now());
  if (!a) throw new Error("no session");
  return { token: r.value.token, a: { ...a, requestId: `req-${cred}` } };
}

const teamAudits = () =>
  t.owner<{ actor: string; action: string; subject_id: string; note: string | null; admin_id: string | null; category: string | null; before: string | null; after: string | null; request_id: string | null; auth: string | null }[]>`
    select actor, action, subject_id, note, admin_id, category, before, after, request_id, auth from ops_audit where action not in ('admin:signin') order by at, id`;
const statusOf = async (id: string) => (await t.owner<{ role: string; status: string }[]>`select role, status from admins where id = ${id}`)[0];
const activeOwners = async () => (await t.owner<{ n: number }[]>`select count(*)::int as n from admins where role = 'owner' and status = 'active'`)[0]?.n;

let probe: postgres.Sql | undefined;
afterAll(async () => {
  await probe?.end();
});

/**
 * Runs `race` while a separate owner transaction holds the locks `lock` takes, and lets go only once two sessions
 * wait on a lock: both racers have done every read that does not block, so their writes truly overlap.
 */
async function whileHeld<T>(lock: (q: postgres.TransactionSql) => Promise<unknown>, race: () => Array<Promise<T>>): Promise<T[]> {
  probe ??= postgres(t.ownerUrl, { max: 2, onnotice: () => {} });
  let release = () => {};
  const released = new Promise<void>((r) => (release = r));
  let held = () => {};
  const isHeld = new Promise<void>((r) => (held = r));
  const holder = probe.begin(async (q) => {
    await lock(q);
    held();
    await released;
  });
  await isHeld;
  const running = Promise.all(race());
  for (let i = 0; ; i++) {
    const [w] = await probe<{ n: number }[]>`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
    if ((w?.n ?? 0) >= 2) break;
    if (i > 500) throw new Error("the racers never blocked");
    await new Promise((r) => setTimeout(r, 10));
  }
  release();
  await holder;
  return running;
}

let OWNER: string;
beforeEach(async () => {
  clock = new FixedClock(NOW);
  notifier = createFakeNotifier();
  OWNER = await seedAdmin("owner@settle.test", "Olu", "owner", "cred-owner");
});

describe("invites", () => {
  it("an invite emails the link through the notifier and stores only the token hash", async () => {
    const { a } = await signIn("cred-owner");
    const r = await invite(team(), a, { email: "Ada@Settle.test", name: "Ada", role: "operations", reason: "new operations lead" });
    expect(r).toMatchObject({ kind: "ok", value: { sent: true } });
    if (r.kind !== "ok") return;
    expect(r.value).not.toHaveProperty("link");
    const sent = await notifier.sent();
    expect(sent).toEqual([{ channel: "email", to: "ada@settle.test", template: "admin_invite", data: { inviter: "Olu", role: "Operations", link: expect.any(String) } }]);
    const link = sent[0]?.data["link"] ?? "";
    expect(link).toMatch(new RegExp(`^${ORIGIN}/admin/join#t=[A-Za-z0-9_-]{43}$`));
    const token = new URLSearchParams(new URL(link).hash.slice(1)).get("t") ?? "";

    const [row] = await t.owner<{ token_sha256: Buffer; admin_id: string; expires_at: Date }[]>`select * from admin_invites`;
    expect(row?.token_sha256.equals(sha(token))).toBe(true);
    expect(row).toMatchObject({ admin_id: r.value.adminId, expires_at: new Date(NOW.getTime() + ADMIN_SESSION.inviteMs) });
    expect(await statusOf(r.value.adminId)).toEqual({ role: "operations", status: "invited" });
    expect(await t.owner`select 1 from outbox`).toHaveLength(0);
    // The token is nowhere in the database: only its hash.
    const dump = JSON.stringify(await t.owner`select * from ops_audit`) + JSON.stringify(await t.owner`select * from admins`);
    expect(dump).not.toContain(token);
    expect(await teamAudits()).toEqual([
      { actor: `admin:${OWNER}`, action: "admin:invite", subject_id: r.value.adminId, note: "new operations lead", admin_id: OWNER, category: "TEAM", before: null, after: "Operations", request_id: "req-cred-owner", auth: "passkey:cross-platform" },
    ]);
    expect(await startJoin(auth(), token)).toMatchObject({ kind: "ok", value: { name: "Ada", role: "operations", inviter: "Olu" } });
  });

  it("an invite whose email is rejected or unknown returns the link once for the inviter", async () => {
    const { a } = await signIn("cred-owner");
    const failing: Array<[string, Notifier]> = [
      ["rejected", { send: async () => rejected("NOTIFY_REJECTED", "bounced") }],
      ["unknown", { send: async () => unknown("timeout") }],
      ["throws", { send: async () => { throw new Error("down"); } }],
    ];
    for (const [label, n] of failing) {
      const r = await invite(team(n), a, { email: `${label}@settle.test`, name: label, role: "support", reason: "support hire" });
      expect(r, label).toMatchObject({ kind: "ok", value: { sent: false, link: expect.stringMatching(/\/admin\/join#t=/) } });
      if (r.kind !== "ok" || r.value.sent) continue;
      // The admin row and the audit row committed, and the link works.
      expect(await statusOf(r.value.adminId)).toEqual({ role: "support", status: "invited" });
      expect((await startJoin(auth(), new URLSearchParams(new URL(r.value.link).hash.slice(1)).get("t") ?? "")).kind).toBe("ok");
    }
    expect((await teamAudits()).map((x) => x.action)).toEqual(["admin:invite", "admin:invite", "admin:invite"]);
    // A sent invite never returns the link.
    expect(await invite(team({ send: async () => ok(undefined) }), a, { email: "ok@settle.test", name: "Ok", role: "support", reason: "support hire" })).toMatchObject({
      kind: "ok",
      value: { sent: true },
    });
  });

  it("an invite needs team.manage, sudo, a clean reason and a valid invitee", async () => {
    await seedAdmin("ops@settle.test", "Ops", "operations", "cred-ops");
    const { a: ops } = await signIn("cred-ops");
    const i = { email: "x@settle.test", name: "X", role: "support" as const, reason: "support hire" };
    expect(await invite(team(), ops, i)).toMatchObject({ kind: "rejected", code: "ADMIN_FORBIDDEN" });
    const { a } = await signIn("cred-owner");
    expect(await invite(team(), { ...a, sudoUntil: clock.now() }, i)).toMatchObject({ kind: "rejected", code: "ADMIN_SUDO_REQUIRED" });
    expect(await invite(team(), a, { ...i, reason: " " })).toMatchObject({ kind: "rejected", code: "ADMIN_REASON_REQUIRED" });
    expect(await invite(team(), a, { ...i, reason: "call 08012345678" })).toMatchObject({ kind: "rejected", code: "ADMIN_REASON_PII" });
    expect(await invite(team(), a, { ...i, email: "not-an-email" })).toMatchObject({ kind: "rejected", code: "VALIDATION" });
    expect(await invite(team(), a, { ...i, role: "boss" as AdminRole })).toMatchObject({ kind: "rejected", code: "VALIDATION" });
    expect(await t.owner`select 1 from admins where email = 'x@settle.test'`).toHaveLength(0);
  });

  it("re-inviting an active admin is refused and mints no invite", async () => {
    const second = await seedAdmin("o2@settle.test", "Two", "owner", "cred-o2");
    await seedAdmin("ops@settle.test", "Ops", "operations", "cred-ops");
    const { a } = await signIn("cred-owner");
    for (const [email, role] of [["o2@settle.test", "owner"], ["ops@settle.test", "operations"], ["ops@settle.test", "owner"]] as const) {
      expect(await invite(team(), a, { email, name: "X", role, reason: "lost passkey" }), email).toMatchObject({ kind: "rejected", code: "ADMIN_FORBIDDEN" });
    }
    expect(await inviteFromCli({ uow: t.adminUow, clock, random, adminOrigin: ORIGIN }, { email: "o2@settle.test", name: "Two", role: "owner", actor: "ops-cli:root", note: "lost passkey" })).toMatchObject({
      kind: "rejected",
      code: "ADMIN_FORBIDDEN",
    });
    expect(await t.owner`select 1 from admin_invites`).toHaveLength(0);
    expect(await notifier.sent()).toEqual([]);
    expect(await teamAudits()).toEqual([]);
    expect(await statusOf(second)).toEqual({ role: "owner", status: "active" });
  });

  it("a new invite supersedes the admin's earlier links", async () => {
    const { a } = await signIn("cred-owner");
    const tokens: string[] = [];
    for (let n = 0; n < 2; n++) {
      const r = await invite(team({ send: async () => unknown("timeout") }), a, { email: "new@settle.test", name: "New", role: "support", reason: "support hire" });
      if (r.kind !== "ok" || r.value.sent) throw new Error("invite");
      tokens.push(new URLSearchParams(new URL(r.value.link).hash.slice(1)).get("t") ?? "");
    }
    expect(await startJoin(auth(), tokens[0] ?? "")).toMatchObject({ kind: "rejected", code: "ADMIN_INVITE_INVALID" });
    expect((await startJoin(auth(), tokens[1] ?? "")).kind).toBe("ok");
  });

  it("the CLI invite returns the link without sending email", async () => {
    const r = await inviteFromCli({ uow: t.adminUow, clock, random, adminOrigin: ORIGIN }, { email: "first@settle.test", name: "First", role: "owner", actor: "ops-cli:root", note: "bootstrap owner" });
    expect(r).toMatchObject({ kind: "ok", value: { link: expect.stringMatching(/^https:\/\/admin\.settle\.test\/admin\/join#t=/) } });
    expect(await notifier.sent()).toEqual([]);
    expect(await teamAudits()).toEqual([
      { actor: "ops-cli:root", action: "admin:invite", subject_id: r.kind === "ok" ? r.value.adminId : "", note: "bootstrap owner", admin_id: null, category: "TEAM", before: null, after: "Owner", request_id: null, auth: null },
    ]);
    expect(await inviteFromCli({ uow: t.adminUow, clock, random, adminOrigin: ORIGIN }, { email: "y@settle.test", name: "Y", role: "owner", actor: "ops-cli:root", note: "born 1990-01-01" })).toMatchObject({
      kind: "rejected",
      code: "ADMIN_REASON_PII",
    });
  });
});

describe("team rules", () => {
  it("an admin cannot change their own role", async () => {
    const second = await seedAdmin("o2@settle.test", "Two", "owner", "cred-o2");
    const { a } = await signIn("cred-owner");
    expect(await changeRole(team(), a, { adminId: OWNER, role: "operations", reason: "stepping back" })).toMatchObject({ kind: "rejected", code: "ADMIN_FORBIDDEN" });
    expect(await disable(team(), a, { adminId: OWNER, reason: "leaving" })).toMatchObject({ kind: "rejected", code: "ADMIN_FORBIDDEN" });
    expect(await statusOf(OWNER)).toEqual({ role: "owner", status: "active" });
    expect(await changeRole(team(), a, { adminId: second, role: "support", reason: "moving to support" })).toEqual({ kind: "ok", value: { before: "owner", after: "support" } });
    expect(await teamAudits()).toEqual([
      { actor: `admin:${OWNER}`, action: "admin:role", subject_id: second, note: "moving to support", admin_id: OWNER, category: "TEAM", before: "Owner", after: "Support", request_id: "req-cred-owner", auth: "passkey:cross-platform" },
    ]);
  });

  it("the last active owner cannot be demoted or disabled", async () => {
    const second = await seedAdmin("o2@settle.test", "Two", "owner", "cred-o2");
    const { a } = await signIn("cred-owner");
    // Two signs in while still an Owner, then Olu demotes Two: Olu is now the last active Owner.
    const { a: stale } = await signIn("cred-o2");
    expect((await changeRole(team(), a, { adminId: second, role: "operations", reason: "role change" })).kind).toBe("ok");
    // An invited Owner does not count.
    await inviteFromCli({ uow: t.adminUow, clock, random, adminOrigin: ORIGIN }, { email: "o3@settle.test", name: "Three", role: "owner", actor: "ops-cli:root", note: "spare owner" });
    expect(await activeOwners()).toBe(1);
    // Two's request was resolved as an Owner; the rule is checked in the transaction, under the Owner rows' lock.
    expect(await changeRole(team(), stale, { adminId: OWNER, role: "operations", reason: "role change" })).toMatchObject({ kind: "rejected", code: "ADMIN_LAST_OWNER" });
    expect(await disable(team(), stale, { adminId: OWNER, reason: "left the company" })).toMatchObject({ kind: "rejected", code: "ADMIN_LAST_OWNER" });
    // Nor can the last Owner demote or disable themselves.
    expect(await changeRole(team(), a, { adminId: OWNER, role: "operations", reason: "role change" })).toMatchObject({ kind: "rejected", code: "ADMIN_FORBIDDEN" });
    expect(await disable(team(), a, { adminId: OWNER, reason: "leaving" })).toMatchObject({ kind: "rejected", code: "ADMIN_FORBIDDEN" });
    expect(await statusOf(OWNER)).toEqual({ role: "owner", status: "active" });
    // A disabled Owner does not count either: with Two promoted again, Olu may be demoted, then Two is the last.
    expect((await changeRole(team(), a, { adminId: second, role: "owner", reason: "role change" })).kind).toBe("ok");
    expect((await changeRole(team(), stale, { adminId: OWNER, role: "support", reason: "role change" })).kind).toBe("ok");
    expect(await disable(team(), a, { adminId: second, reason: "left the company" })).toMatchObject({ kind: "rejected", code: "ADMIN_LAST_OWNER" });
    expect(await activeOwners()).toBe(1);
    expect((await teamAudits()).map((x) => [x.action, x.subject_id, x.before, x.after])).toEqual([
      ["admin:role", second, "Owner", "Operations"],
      ["admin:invite", expect.any(String), null, "Owner"],
      ["admin:role", second, "Operations", "Owner"],
      ["admin:role", OWNER, "Owner", "Support"],
    ]);
  });

  it("two owners demoting each other at once leaves one owner", async () => {
    const two = await seedAdmin("o2@settle.test", "Two", "owner", "cred-o2");
    const { a } = await signIn("cred-owner");
    const { a: b } = await signIn("cred-o2");
    const [x, y] = await whileHeld(
      (q) => q`select id from admins for update`,
      () => [
        changeRole(team(), a, { adminId: two, role: "operations", reason: "role change" }),
        changeRole(team(), b, { adminId: OWNER, role: "operations", reason: "role change" }),
      ],
    );
    expect([x?.kind, y?.kind].sort()).toEqual(["ok", "rejected"]);
    const refused = x?.kind === "rejected" ? x : y;
    expect(refused).toMatchObject({ kind: "rejected", code: "ADMIN_LAST_OWNER" });
    expect(await activeOwners()).toBe(1);
  });

  it("disabling an admin ends their sessions at the next request", async () => {
    const sup = await seedAdmin("sup@settle.test", "Sup", "support", "cred-sup");
    const { token } = await signIn("cred-sup");
    const { token: other } = await signIn("cred-sup");
    const { a } = await signIn("cred-owner");
    expect(await resolveAdmin(auth(), token, clock.now())).not.toBeNull();
    expect(await disable(team(), a, { adminId: sup, reason: "left the company" })).toEqual({ kind: "ok", value: { sessionsEnded: 2 } });
    expect(await resolveAdmin(auth(), token, clock.now())).toBeNull();
    expect(await resolveAdmin(auth(), other, clock.now())).toBeNull();
    expect(await statusOf(sup)).toEqual({ role: "support", status: "disabled" });
    expect((await teamAudits()).map((x) => [x.action, x.before, x.after])).toEqual([["admin:disable", "active", "disabled"]]);

    // Their passkeys are revoked too: a later re-invite joins with a new passkey and cannot revive the old one.
    expect(await t.owner`select 1 from admin_passkeys where admin_id = ${sup} and revoked_at is null`).toHaveLength(0);
    const again = await invite(team({ send: async () => unknown("timeout") }), a, { email: "sup@settle.test", name: "Sup", role: "support", reason: "rejoining" });
    if (again.kind !== "ok" || again.value.sent) throw new Error("invite");
    const joinToken = new URLSearchParams(new URL(again.value.link).hash.slice(1)).get("t") ?? "";
    const start = await startJoin(auth(), joinToken);
    if (start.kind !== "ok") throw new Error("join");
    expect((await finishJoin(auth(), { token: joinToken, challengeId: start.value.challengeId, response: fakePasskey("cred-sup-new"), userAgent: "x" })).kind).toBe("ok");
    const { challengeId } = await startSignIn(auth());
    expect(await finishSignIn(auth(), { challengeId, response: fakePasskey("cred-sup"), userAgent: "x" })).toMatchObject({ kind: "rejected", code: "ADMIN_SIGNIN_FAILED" });

    // The status is read on every request: a status changed under a live session ends it too.
    const ops = await seedAdmin("ops@settle.test", "Ops", "operations", "cred-ops");
    const { token: live } = await signIn("cred-ops");
    await t.owner`update admins set status = 'disabled' where id = ${ops}`;
    expect(await resolveAdmin(auth(), live, clock.now())).toBeNull();
  });
});
