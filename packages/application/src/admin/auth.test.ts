import { newId, type AdminRole } from "@settle/contracts";
import { createFakePasskeys, fakePasskey, FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { Logger, RandomSource } from "@settle/ports";
import { createHash, randomBytes, randomInt } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  ADMIN_SESSION,
  finishAddPasskey,
  finishJoin,
  finishSignIn,
  finishSudo,
  resolveAdmin,
  revokePasskey,
  signOut,
  startAddPasskey,
  startJoin,
  startSignIn,
  startSudo,
  type AdminAuthDeps,
  type AdminCaller,
} from "./auth.js";
import { inviteFromCli } from "./team.js";

const t = useTestDb();
const NOW = new Date("2026-12-10T10:00:00Z");
const MIN = 60_000;
const ORIGIN = "https://admin.settle.test";
const OWNER = "0192f0a0-0000-7000-8000-0000000000a1";

const random: RandomSource = { bytes: (n) => new Uint8Array(randomBytes(n)), digits: (n) => Array.from({ length: n }, () => randomInt(10)).join("") };
type Line = { level: string; event: string; fields: Record<string, unknown> | undefined };
let lines: Line[];
const log: Logger = {
  info: (event, fields) => lines.push({ level: "info", event, fields }),
  warn: (event, fields) => lines.push({ level: "warn", event, fields }),
  error: (event, fields) => lines.push({ level: "error", event, fields }),
  child: () => log,
};
let clock: FixedClock;
const passkeys = createFakePasskeys();
const deps = (): AdminAuthDeps => ({ uow: t.adminUow, clock, random, passkeys, log, rp: { id: "admin.settle.test", origin: ORIGIN } });
const sha = (s: string) => createHash("sha256").update(s).digest();
const at = (ms: number) => new Date(NOW.getTime() + ms);

/** An active admin with one passkey (`cred`), stored as the fake verifier would register it. */
async function seedAdmin(o: { id?: string; email: string; name: string; role: AdminRole; cred: string; status?: "active" | "disabled" }): Promise<{ id: string; passkeyId: string }> {
  const id = o.id ?? newId();
  const reg = await passkeys.verifyRegistration({ response: fakePasskey(o.cred), challenge: "x", origin: ORIGIN, rpId: "admin.settle.test" });
  if (reg.kind !== "ok") throw new Error("seed");
  const passkeyId = newId();
  await t.adminUow.run(async (r) => {
    await r.admin.insertAdmin({ id, email: o.email, name: o.name, role: o.role, status: o.status ?? "active", invitedBy: null, createdAt: NOW });
    await r.admin.insertPasskey({ id: passkeyId, adminId: id, credentialId: o.cred, publicKey: reg.value.publicKey, signCount: 0, transports: [], attachment: "platform", name: "Laptop", createdAt: NOW });
  });
  return { id, passkeyId };
}

async function signIn(cred: string, counter = 0): Promise<string> {
  const { challengeId } = await startSignIn(deps());
  const r = await finishSignIn(deps(), { challengeId, response: fakePasskey(cred, { counter }), userAgent: "Safari" });
  if (r.kind !== "ok") throw new Error(`sign-in failed: ${r.kind === "rejected" ? r.code : r.evidence}`);
  return r.value.token;
}

async function caller(token: string): Promise<AdminCaller> {
  const a = await resolveAdmin(deps(), token, clock.now());
  if (!a) throw new Error("no session");
  return { ...a, requestId: "req-1" };
}

const audits = () =>
  t.owner<{ actor: string; action: string; subject_id: string; note: string | null; admin_id: string | null; category: string | null; request_id: string | null; auth: string | null }[]>`
    select actor, action, subject_id, note, admin_id, category, request_id, auth from ops_audit order by at, id`;
const count = async (table: string) => (await t.owner.unsafe<{ n: number }[]>(`select count(*)::int as n from ${table}`))[0]?.n;

let probe: postgres.Sql | undefined;
afterAll(async () => {
  await probe?.end();
});

/**
 * Runs the racers while a separate owner transaction holds the locks `lock` takes. Each racer starts once the one
 * before it waits on a lock, so they queue in order; the holder lets go once all wait. Every racer has then done
 * every read that does not block, so their writes truly overlap.
 */
async function whileHeld<T>(lock: (q: postgres.TransactionSql) => Promise<unknown>, racers: Array<() => Promise<T>>): Promise<T[]> {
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
  const running: Array<Promise<T>> = [];
  for (const racer of racers) {
    running.push(racer());
    for (let i = 0; ; i++) {
      const [w] = await probe<{ n: number }[]>`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
      if ((w?.n ?? 0) >= running.length) break;
      if (i > 500) throw new Error("the racers never blocked");
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  release();
  await holder;
  return Promise.all(running);
}

beforeEach(async () => {
  clock = new FixedClock(NOW);
  lines = [];
  await seedAdmin({ id: OWNER, email: "owner@settle.test", name: "Olu", role: "owner", cred: "cred-owner" });
});

describe("admin sign-in", () => {
  it("sign-in with a known passkey makes a session with sudo now", async () => {
    const { challengeId, options } = await startSignIn(deps());
    expect(options).toMatchObject({ userVerification: "required", rpId: "admin.settle.test" });
    const r = await finishSignIn(deps(), { challengeId, response: fakePasskey("cred-owner"), userAgent: "Safari" });
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(r.value.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.value.admin).toMatchObject({ id: OWNER, name: "Olu", email: "owner@settle.test", role: "owner", sudoUntil: at(5 * MIN).toISOString() });
    expect(r.value.admin.permissions).toContain("team.manage");
    const [s] = await t.owner<{ token_sha256: Buffer; sudo_at: Date; created_at: Date; expires_at: Date; user_agent: string }[]>`select * from admin_sessions`;
    expect(s?.token_sha256.equals(sha(r.value.token))).toBe(true);
    expect(s).toMatchObject({ sudo_at: NOW, created_at: NOW, expires_at: at(ADMIN_SESSION.absoluteMs), user_agent: "Safari" });
    expect(await resolveAdmin(deps(), r.value.token, at(MIN))).toEqual({
      adminId: OWNER, role: "owner", name: "Olu", sessionId: expect.any(String), auth: "passkey:platform", sudoUntil: at(ADMIN_SESSION.sudoMs),
    });
    expect((await audits()).map((x) => [x.action, x.subject_id, x.admin_id, x.category])).toEqual([["admin:signin", OWNER, OWNER, "TEAM"]]);
    // The token, challenge and public key never reach a log line.
    expect(JSON.stringify(lines)).not.toContain(r.value.token);
  });

  it("an unknown credential, a revoked passkey and a disabled admin all answer ADMIN_SIGNIN_FAILED", async () => {
    const answers = [];
    const { challengeId: c1 } = await startSignIn(deps());
    answers.push(await finishSignIn(deps(), { challengeId: c1, response: fakePasskey("cred-nobody"), userAgent: "x" }));

    const revoked = await seedAdmin({ email: "rev@settle.test", name: "Rev", role: "support", cred: "cred-rev" });
    await t.adminUow.run((r) => r.admin.revokePasskey(revoked.passkeyId, NOW));
    const { challengeId: c2 } = await startSignIn(deps());
    answers.push(await finishSignIn(deps(), { challengeId: c2, response: fakePasskey("cred-rev"), userAgent: "x" }));

    await seedAdmin({ email: "dis@settle.test", name: "Dis", role: "support", cred: "cred-dis", status: "disabled" });
    const { challengeId: c3 } = await startSignIn(deps());
    answers.push(await finishSignIn(deps(), { challengeId: c3, response: fakePasskey("cred-dis"), userAgent: "x" }));

    const { challengeId: c4 } = await startSignIn(deps());
    answers.push(await finishSignIn(deps(), { challengeId: c4, response: fakePasskey("cred-owner", { uv: false }), userAgent: "x" }));
    const { challengeId: c5 } = await startSignIn(deps());
    answers.push(await finishSignIn(deps(), { challengeId: c5, response: { junk: true }, userAgent: "x" }));

    expect(answers).toEqual(Array(5).fill(answers[0]));
    expect(answers[0]).toMatchObject({ kind: "rejected", code: "ADMIN_SIGNIN_FAILED" });
    expect(await count("admin_sessions")).toBe(0);
  });

  it("a counter that goes backwards is refused and alerts", async () => {
    await signIn("cred-owner", 7);
    const { challengeId } = await startSignIn(deps());
    const r = await finishSignIn(deps(), { challengeId, response: fakePasskey("cred-owner", { counter: 7 }), userAgent: "x" });
    expect(r).toMatchObject({ kind: "rejected", code: "ADMIN_SIGNIN_FAILED" });
    const [pk] = await t.owner<{ id: string; sign_count: string }[]>`select id, sign_count from admin_passkeys where credential_id = 'cred-owner'`;
    expect(lines.filter((l) => l.level === "error")).toEqual([{ level: "error", event: "admin.passkey_counter_regressed", fields: { adminId: OWNER, passkeyId: pk?.id } }]);
    expect(Number(pk?.sign_count)).toBe(7);
    expect(await count("admin_sessions")).toBe(1);
    // A counter that stays at zero (most platform passkeys) is not a regression.
    await seedAdmin({ email: "zero@settle.test", name: "Zero", role: "support", cred: "cred-zero" });
    await signIn("cred-zero", 0);
    await signIn("cred-zero", 0);
  });

  it("two assertions racing against one stored counter: the lower never wins", async () => {
    await signIn("cred-owner", 5);
    const [c8, c6] = [await startSignIn(deps()), await startSignIn(deps())];
    lines = [];
    // The real key (8) takes the passkey row first; a clone (6), read against the same stored 5, comes second.
    const [real, clone] = await whileHeld((q) => q`select id from admin_passkeys for update`, [
      () => finishSignIn(deps(), { challengeId: c8.challengeId, response: fakePasskey("cred-owner", { counter: 8 }), userAgent: "x" }),
      () => finishSignIn(deps(), { challengeId: c6.challengeId, response: fakePasskey("cred-owner", { counter: 6 }), userAgent: "x" }),
    ]);
    expect(real?.kind).toBe("ok");
    expect(clone).toMatchObject({ kind: "rejected", code: "ADMIN_SIGNIN_FAILED" });
    expect(Number((await t.owner<{ sign_count: string }[]>`select sign_count from admin_passkeys where credential_id = 'cred-owner'`)[0]?.sign_count)).toBe(8);
    expect(lines.filter((l) => l.event === "admin.passkey_counter_regressed")).toHaveLength(1);
    // A clone at 7 is still refused afterwards.
    const { challengeId } = await startSignIn(deps());
    expect(await finishSignIn(deps(), { challengeId, response: fakePasskey("cred-owner", { counter: 7 }), userAgent: "x" })).toMatchObject({ code: "ADMIN_SIGNIN_FAILED" });
  });

  it("a challenge cannot be replayed", async () => {
    const { challengeId } = await startSignIn(deps());
    expect((await finishSignIn(deps(), { challengeId, response: fakePasskey("cred-owner"), userAgent: "x" })).kind).toBe("ok");
    expect(await finishSignIn(deps(), { challengeId, response: fakePasskey("cred-owner"), userAgent: "x" })).toMatchObject({ code: "ADMIN_SIGNIN_FAILED" });
    // A failed attempt spends the challenge too.
    const { challengeId: spent } = await startSignIn(deps());
    await finishSignIn(deps(), { challengeId: spent, response: fakePasskey("cred-owner", { uv: false }), userAgent: "x" });
    expect(await finishSignIn(deps(), { challengeId: spent, response: fakePasskey("cred-owner"), userAgent: "x" })).toMatchObject({ code: "ADMIN_SIGNIN_FAILED" });
    // A sudo challenge is not a sign-in challenge, and a challenge lasts 5 minutes.
    const a = await caller(await signIn("cred-owner"));
    const sudo = await startSudo(deps(), a);
    expect(await finishSignIn(deps(), { challengeId: sudo.challengeId, response: fakePasskey("cred-owner"), userAgent: "x" })).toMatchObject({ code: "ADMIN_SIGNIN_FAILED" });
    const { challengeId: late } = await startSignIn(deps());
    clock.advance(ADMIN_SESSION.challengeMs);
    expect(await finishSignIn(deps(), { challengeId: late, response: fakePasskey("cred-owner"), userAgent: "x" })).toMatchObject({ code: "ADMIN_SIGNIN_FAILED" });
    expect(await count("admin_sessions")).toBe(2);
  });

  it("an assertion whose user handle names another admin is refused", async () => {
    const other = createFakePasskeys();
    const named = { ...other, verifyAuthentication: async () => ({ kind: "ok" as const, value: { signCount: 0, userHandle: newId() } }) };
    const { challengeId } = await startSignIn(deps());
    expect(await finishSignIn({ ...deps(), passkeys: named }, { challengeId, response: fakePasskey("cred-owner"), userAgent: "x" })).toMatchObject({ code: "ADMIN_SIGNIN_FAILED" });
  });
});

describe("admin sessions", () => {
  it("a session idle 30 minutes is gone; one at 12 hours is gone", async () => {
    const idle = await signIn("cred-owner");
    expect(await resolveAdmin(deps(), idle, at(29 * MIN))).not.toBeNull();
    expect(await resolveAdmin(deps(), idle, at(59 * MIN))).toBeNull();
    expect(await resolveAdmin(deps(), idle, at(60 * MIN))).toBeNull();

    const busy = await signIn("cred-owner");
    for (let m = 20; m < 12 * 60; m += 20) expect(await resolveAdmin(deps(), busy, at(m * MIN)), `minute ${m}`).not.toBeNull();
    expect(await resolveAdmin(deps(), busy, at(ADMIN_SESSION.absoluteMs))).toBeNull();
    expect(await resolveAdmin(deps(), "", NOW)).toBeNull();
    expect(await resolveAdmin(deps(), "not-a-token", NOW)).toBeNull();
  });

  it("sudo lapses after 5 minutes", async () => {
    const token = await signIn("cred-owner");
    clock.advance(ADMIN_SESSION.sudoMs - 1);
    expect((await startAddPasskey(deps(), await caller(token))).kind).toBe("ok");
    clock.advance(1);
    const a = await caller(token);
    expect(a.sudoUntil).toEqual(at(ADMIN_SESSION.sudoMs));
    expect(await startAddPasskey(deps(), a)).toMatchObject({ kind: "rejected", code: "ADMIN_SUDO_REQUIRED" });

    const { challengeId, options } = await startSudo(deps(), a);
    expect(options).toMatchObject({ allowCredentials: [expect.objectContaining({ id: "cred-owner" })] });
    clock.advance(MIN);
    expect(await finishSudo(deps(), a, { challengeId, response: fakePasskey("cred-owner") })).toEqual({ kind: "ok", value: { sudoUntil: at(6 * MIN + ADMIN_SESSION.sudoMs) } });
    const again = await caller(token);
    expect(again.sudoUntil).toEqual(at(6 * MIN + ADMIN_SESSION.sudoMs));
    expect((await startAddPasskey(deps(), again)).kind).toBe("ok");
    expect((await audits()).map((x) => [x.action, x.request_id])).toEqual([["admin:signin", null], ["admin:sudo", "req-1"]]);
  });

  it("sudo needs the caller's own passkey", async () => {
    const other = await seedAdmin({ email: "sup@settle.test", name: "Sup", role: "support", cred: "cred-sup" });
    const a = await caller(await signIn("cred-owner"));
    const { challengeId } = await startSudo(deps(), a);
    expect(await finishSudo(deps(), a, { challengeId, response: fakePasskey("cred-sup") })).toMatchObject({ kind: "rejected", code: "ADMIN_SIGNIN_FAILED" });
    const b = await caller(await signIn("cred-sup"));
    expect(b.adminId).toBe(other.id);
    expect(await finishSudo(deps(), b, { challengeId, response: fakePasskey("cred-sup") })).toMatchObject({ kind: "rejected", code: "ADMIN_SIGNIN_FAILED" });
  });

  it("a sudo challenge is bound to the session that asked for it", async () => {
    const a = await caller(await signIn("cred-owner"));
    const other = await caller(await signIn("cred-owner"));
    expect(other.sessionId).not.toBe(a.sessionId);
    const { challengeId } = await startSudo(deps(), a);
    expect(await finishSudo(deps(), other, { challengeId, response: fakePasskey("cred-owner") })).toMatchObject({ kind: "rejected", code: "ADMIN_SIGNIN_FAILED" });
    const fresh = await startSudo(deps(), a);
    expect((await finishSudo(deps(), a, { challengeId: fresh.challengeId, response: fakePasskey("cred-owner") })).kind).toBe("ok");
  });

  it("signing out ends the session", async () => {
    const token = await signIn("cred-owner");
    await signOut(deps(), await caller(token));
    expect(await resolveAdmin(deps(), token, clock.now())).toBeNull();
    expect((await audits()).map((x) => x.action)).toEqual(["admin:signin", "admin:signout"]);
  });

  it("expired challenges, ended sessions and used invites are purged when a challenge or session is made", async () => {
    await startSignIn(deps());
    const ended = await signIn("cred-owner");
    await signOut(deps(), await caller(ended));
    const link = await inviteFromCli({ uow: t.adminUow, clock, random, adminOrigin: ORIGIN }, { email: "new@settle.test", name: "New", role: "support", actor: "ops-cli:t", note: "first support hire" });
    if (link.kind !== "ok") throw new Error("invite");
    const token = new URLSearchParams(new URL(link.value.link).hash.slice(1)).get("t") ?? "";
    const join = await startJoin(deps(), token);
    if (join.kind !== "ok") throw new Error("join");
    expect((await finishJoin(deps(), { token, challengeId: join.value.challengeId, response: fakePasskey("cred-new"), userAgent: "x" })).kind).toBe("ok");
    expect(await count("webauthn_challenges")).toBeGreaterThan(0);
    clock.advance(ADMIN_SESSION.challengeMs);
    await startSignIn(deps());
    // Only the new challenge, the join's live session and nothing of the used invite remain.
    expect(await count("webauthn_challenges")).toBe(1);
    expect(await count("admin_sessions")).toBe(1);
    expect(await count("admin_invites")).toBe(0);
  });
});

describe("joining", () => {
  it("an invite joins once and expires after 48 hours", async () => {
    const cli = { uow: t.adminUow, clock, random, adminOrigin: ORIGIN };
    const inv = await inviteFromCli(cli, { email: "Ada@Settle.test", name: "Ada", role: "operations", actor: "ops-cli:t", note: "new operations lead" });
    if (inv.kind !== "ok") throw new Error("invite");
    expect(inv.value.link).toMatch(new RegExp(`^${ORIGIN}/admin/join#t=[A-Za-z0-9_-]{43}$`));
    const token = new URLSearchParams(new URL(inv.value.link).hash.slice(1)).get("t") ?? "";

    const start = await startJoin(deps(), token);
    expect(start).toMatchObject({ kind: "ok", value: { name: "Ada", role: "operations", inviter: "Settle" } });
    if (start.kind !== "ok") return;
    expect(start.value.options).toMatchObject({ user: { name: "ada@settle.test", displayName: "Ada" }, authenticatorSelection: { userVerification: "required", residentKey: "required" } });
    const joined = await finishJoin(deps(), { token, challengeId: start.value.challengeId, response: fakePasskey("cred-ada"), userAgent: "Firefox" });
    expect(joined).toMatchObject({ kind: "ok", value: { admin: { email: "ada@settle.test", role: "operations" } } });
    if (joined.kind !== "ok") return;
    const a = await caller(joined.value.token);
    expect(a).toMatchObject({ adminId: inv.value.adminId, role: "operations" });
    expect(a.sudoUntil).toEqual(at(ADMIN_SESSION.sudoMs));
    expect((await t.owner<{ status: string }[]>`select status from admins where id = ${inv.value.adminId}`)[0]?.status).toBe("active");
    expect((await audits()).map((x) => [x.action, x.subject_id, x.actor])).toEqual([
      ["admin:invite", inv.value.adminId, "ops-cli:t"],
      ["admin:join", inv.value.adminId, `admin:${inv.value.adminId}`],
    ]);

    // Once: the link and the challenge are spent.
    expect(await startJoin(deps(), token)).toMatchObject({ kind: "rejected", code: "ADMIN_INVITE_INVALID" });
    expect(await finishJoin(deps(), { token, challengeId: start.value.challengeId, response: fakePasskey("cred-ada-2"), userAgent: "x" })).toMatchObject({ kind: "rejected", code: "ADMIN_INVITE_INVALID" });

    // 48 hours: valid a millisecond before, gone at the mark.
    const late = await inviteFromCli(cli, { email: "bo@settle.test", name: "Bo", role: "support", actor: "ops-cli:t", note: "support cover" });
    if (late.kind !== "ok") throw new Error("invite");
    const lateToken = new URLSearchParams(new URL(late.value.link).hash.slice(1)).get("t") ?? "";
    clock.advance(ADMIN_SESSION.inviteMs - 1);
    const lastChance = await startJoin(deps(), lateToken);
    expect(lastChance.kind).toBe("ok");
    clock.advance(1);
    expect(await startJoin(deps(), lateToken)).toMatchObject({ kind: "rejected", code: "ADMIN_INVITE_INVALID" });
    if (lastChance.kind === "ok") {
      expect(await finishJoin(deps(), { token: lateToken, challengeId: lastChance.value.challengeId, response: fakePasskey("cred-bo"), userAgent: "x" })).toMatchObject({ kind: "rejected" });
    }
    expect(await startJoin(deps(), "unknown-token")).toMatchObject({ kind: "rejected", code: "ADMIN_INVITE_INVALID" });
  });

  it("an active admin never joins again, even with a live invite", async () => {
    const inv = await inviteFromCli({ uow: t.adminUow, clock, random, adminOrigin: ORIGIN }, { email: "di@settle.test", name: "Di", role: "support", actor: "ops-cli:t", note: "support hire" });
    if (inv.kind !== "ok") throw new Error("invite");
    const token = new URLSearchParams(new URL(inv.value.link).hash.slice(1)).get("t") ?? "";
    const started = await startJoin(deps(), token);
    if (started.kind !== "ok") throw new Error("join");
    // Active by now (however it happened): the link adds no passkey to the account.
    await t.owner`update admins set status = 'active' where id = ${inv.value.adminId}`;
    expect(await startJoin(deps(), token)).toMatchObject({ kind: "rejected", code: "ADMIN_INVITE_INVALID" });
    expect(await finishJoin(deps(), { token, challengeId: started.value.challengeId, response: fakePasskey("cred-di"), userAgent: "x" })).toMatchObject({ kind: "rejected", code: "ADMIN_INVITE_INVALID" });
    expect(await count("admin_passkeys")).toBe(1);
    expect(await count("admin_sessions")).toBe(0);
  });

  it("a join whose passkey does not verify keeps the invite", async () => {
    const inv = await inviteFromCli({ uow: t.adminUow, clock, random, adminOrigin: ORIGIN }, { email: "cy@settle.test", name: "Cy", role: "support", actor: "ops-cli:t", note: "support hire" });
    if (inv.kind !== "ok") throw new Error("invite");
    const token = new URLSearchParams(new URL(inv.value.link).hash.slice(1)).get("t") ?? "";
    const s1 = await startJoin(deps(), token);
    if (s1.kind !== "ok") throw new Error("join");
    expect(await finishJoin(deps(), { token, challengeId: s1.value.challengeId, response: fakePasskey("cred-cy", { uv: false }), userAgent: "x" })).toMatchObject({ kind: "rejected", code: "ADMIN_SIGNIN_FAILED" });
    const s2 = await startJoin(deps(), token);
    if (s2.kind !== "ok") throw new Error("join");
    expect((await finishJoin(deps(), { token, challengeId: s2.value.challengeId, response: fakePasskey("cred-cy"), userAgent: "x" })).kind).toBe("ok");
  });
});

describe("passkeys", () => {
  it("an admin's last passkey cannot be revoked", async () => {
    const owner = await t.owner<{ id: string }[]>`select id from admin_passkeys where credential_id = 'cred-owner'`;
    const first = owner[0]?.id ?? "";
    const tokenA = await signIn("cred-owner");
    const a = await caller(tokenA);
    expect(await revokePasskey(deps(), a, { passkeyId: first, reason: "lost laptop" })).toMatchObject({ kind: "rejected", code: "ADMIN_LAST_PASSKEY" });

    const add = await startAddPasskey(deps(), a);
    if (add.kind !== "ok") throw new Error("add");
    expect(add.value.options).toMatchObject({ excludeCredentials: [expect.objectContaining({ id: "cred-owner" })] });
    const added = await finishAddPasskey(deps(), a, { challengeId: add.value.challengeId, response: fakePasskey("cred-owner-2") });
    expect(added.kind).toBe("ok");
    if (added.kind !== "ok") return;

    expect(await revokePasskey(deps(), a, { passkeyId: first, reason: "" })).toMatchObject({ kind: "rejected", code: "ADMIN_REASON_REQUIRED" });
    expect(await revokePasskey(deps(), a, { passkeyId: first, reason: "lost, owner@settle.test" })).toMatchObject({ kind: "rejected", code: "ADMIN_REASON_PII" });
    expect(await revokePasskey(deps(), a, { passkeyId: first, reason: "lost laptop" })).toEqual({ kind: "ok", value: undefined });
    // That passkey signed this session in: revoking it ends the session.
    expect(await resolveAdmin(deps(), tokenA, clock.now())).toBeNull();
    const b = await caller(await signIn("cred-owner-2"));
    expect(await revokePasskey(deps(), b, { passkeyId: added.value.passkeyId, reason: "rotating keys" })).toMatchObject({ kind: "rejected", code: "ADMIN_LAST_PASSKEY" });
    expect((await audits()).map((x) => [x.action, x.note])).toEqual([
      ["admin:signin", null],
      ["admin:passkey:add", null],
      ["admin:passkey:revoke", "lost laptop"],
      ["admin:signin", null],
    ]);
  });

  it("revoking two passkeys at once still leaves one", async () => {
    const a = await caller(await signIn("cred-owner"));
    const add = await startAddPasskey(deps(), a);
    if (add.kind !== "ok") throw new Error("add");
    await finishAddPasskey(deps(), a, { challengeId: add.value.challengeId, response: fakePasskey("cred-owner-2") });
    const ids = (await t.owner<{ id: string }[]>`select id from admin_passkeys order by credential_id`).map((r) => r.id);
    const results = await whileHeld(
      (q) => q`select id from admin_passkeys for update`,
      ids.map((passkeyId) => () => revokePasskey(deps(), a, { passkeyId, reason: "rotating keys" })),
    );
    expect(results.map((r) => r.kind).sort()).toEqual(["ok", "rejected"]);
    expect(await count("admin_passkeys where revoked_at is null")).toBe(1);
  });

  it("revoking a passkey ends the sessions it signed in, and another admin's passkey is not found", async () => {
    const other = await seedAdmin({ email: "sup@settle.test", name: "Sup", role: "support", cred: "cred-sup" });
    const tokenA = await signIn("cred-owner");
    const a = await caller(tokenA);
    expect(await revokePasskey(deps(), a, { passkeyId: other.passkeyId, reason: "not mine" })).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
    const add = await startAddPasskey(deps(), a);
    if (add.kind !== "ok") throw new Error("add");
    await finishAddPasskey(deps(), a, { challengeId: add.value.challengeId, response: fakePasskey("cred-owner-2") });
    const second = await signIn("cred-owner-2");
    const first = (await t.owner<{ id: string }[]>`select id from admin_passkeys where credential_id = 'cred-owner'`)[0]?.id ?? "";
    const b = await caller(second);
    expect((await revokePasskey(deps(), b, { passkeyId: first, reason: "lost laptop" })).kind).toBe("ok");
    expect(await resolveAdmin(deps(), second, clock.now())).not.toBeNull();
    expect(await resolveAdmin(deps(), tokenA, clock.now())).toBeNull();
    const { challengeId } = await startSignIn(deps());
    expect(await finishSignIn(deps(), { challengeId, response: fakePasskey("cred-owner"), userAgent: "x" })).toMatchObject({ code: "ADMIN_SIGNIN_FAILED" });
  });
});
