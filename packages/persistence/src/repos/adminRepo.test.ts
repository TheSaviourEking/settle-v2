import { newId } from "@settle/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDb } from "../test/index.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const OWNER = "0192f0a0-0000-7000-8000-0000000000a1";
const NOW = new Date("2026-12-10T10:00:00Z");
const IDLE_MS = 1_800_000;
const min = (n: number) => new Date(NOW.getTime() + n * 60_000);
const sha = (b: number) => new Uint8Array(32).fill(b);

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada')`;
  await t.adminUow.run((r) => r.admin.insertAdmin({ id: OWNER, email: "Owner@Settle.test", name: "Owner", role: "owner", status: "active", invitedBy: null, createdAt: NOW }));
});

async function passkey(adminId = OWNER, credentialId = "cred-a"): Promise<string> {
  const id = newId();
  await t.adminUow.run((r) =>
    r.admin.insertPasskey({ id, adminId, credentialId, publicKey: new Uint8Array([4, 5, 6]), signCount: 0, transports: ["internal", "hybrid"], attachment: "platform", name: "MacBook", createdAt: NOW }),
  );
  return id;
}

async function session(token: Uint8Array, passkeyId: string): Promise<string> {
  const id = newId();
  await t.adminUow.run((r) =>
    r.admin.insertSession({ id, adminId: OWNER, tokenSha256: token, passkeyId, createdAt: NOW, expiresAt: min(12 * 60), sudoAt: NOW, userAgent: "Safari" }),
  );
  return id;
}

describe("AdminRepo: admins", () => {
  it("stores the email lowercased, finds it case-insensitively and refuses a second admin with it", async () => {
    const a = await t.adminUow.run((r) => r.admin.adminByEmail("OWNER@settle.test"));
    expect(a).toEqual({ id: OWNER, email: "owner@settle.test", name: "Owner", role: "owner", status: "active", invitedBy: null, createdAt: NOW });
    expect(await t.adminUow.run((r) => r.admin.adminById(OWNER))).toEqual(a);
    expect(await t.adminUow.run((r) => r.admin.adminById("nope"))).toBeNull();
    expect(await t.adminUow.run((r) => r.admin.insertAdmin({ id: newId(), email: "owner@SETTLE.test", name: "Dup", role: "support", status: "invited", invitedBy: OWNER, createdAt: NOW }))).toBe(false);
  });

  it("sets role and status, counts active owners and lists admins oldest first", async () => {
    const sup = newId();
    await t.adminUow.run(async (r) => {
      await r.admin.insertAdmin({ id: sup, email: "sup@settle.test", name: "Sup", role: "support", status: "invited", invitedBy: OWNER, createdAt: min(1) });
      expect(await r.admin.activeOwners()).toBe(1);
      expect(await r.admin.setRole(sup, "owner")).toBe(true);
      expect(await r.admin.activeOwners()).toBe(1);
      expect(await r.admin.setStatus(sup, "active")).toBe(true);
      expect(await r.admin.activeOwners()).toBe(2);
      expect(await r.admin.setStatus(OWNER, "disabled")).toBe(true);
      expect(await r.admin.setRole(newId(), "owner")).toBe(false);
    });
    expect((await t.adminUow.run((r) => r.admin.listAdmins())).map((a) => [a.email, a.role, a.status])).toEqual([
      ["owner@settle.test", "owner", "disabled"],
      ["sup@settle.test", "owner", "active"],
    ]);
    expect(await t.owner`select 1 from admins where role = 'nobody'`).toEqual([]);
  });
});

describe("AdminRepo: passkeys", () => {
  it("stores a passkey, finds it by credential, touches it and revokes it once", async () => {
    const id = await passkey();
    const pk = await t.adminUow.run((r) => r.admin.passkeyByCredential("cred-a"));
    expect(pk).toEqual({
      id, adminId: OWNER, credentialId: "cred-a", publicKey: new Uint8Array([4, 5, 6]), signCount: 0, transports: ["internal", "hybrid"],
      attachment: "platform", name: "MacBook", createdAt: NOW, lastUsedAt: null, revokedAt: null,
    });
    if (!pk) throw new Error("no passkey");
    expect(await t.adminUow.run((r) => r.admin.insertPasskey({ ...pk, id: newId() }))).toBe(false);
    await t.adminUow.run((r) => r.admin.touchPasskey(id, 7, min(5)));
    expect(await t.adminUow.run((r) => r.admin.passkeyByCredential("cred-a"))).toMatchObject({ signCount: 7, lastUsedAt: min(5) });
    const other = await passkey(OWNER, "cred-b");
    expect(await t.adminUow.run((r) => r.admin.livePasskeyCount(OWNER))).toBe(2);
    expect(await t.adminUow.run((r) => r.admin.revokePasskey(id, min(6)))).toBe(true);
    expect(await t.adminUow.run((r) => r.admin.revokePasskey(id, min(7)))).toBe(false);
    expect(await t.adminUow.run((r) => r.admin.livePasskeyCount(OWNER))).toBe(1);
    expect((await t.adminUow.run((r) => r.admin.passkeysOf(OWNER))).map((p) => p.id)).toEqual([other]);
    // A revoked passkey is still found by credential, revoked: the caller refuses it.
    expect(await t.adminUow.run((r) => r.admin.passkeyByCredential("cred-a"))).toMatchObject({ revokedAt: min(6) });
    expect(await t.adminUow.run((r) => r.admin.passkeyByCredential("cred-z"))).toBeNull();
  });
});

describe("AdminRepo: sessions", () => {
  it("an idle session is not found after idleMs", async () => {
    const pk = await passkey();
    const token = sha(1);
    await session(token, pk);
    // 29 minutes idle: found, and seen now.
    const s = await t.adminUow.run((r) => r.admin.sessionByToken(token, min(29), IDLE_MS));
    expect(s).toMatchObject({ adminId: OWNER, passkeyId: pk, lastSeenAt: min(29), sudoAt: NOW, userAgent: "Safari", revokedAt: null });
    // Seen at 29: 30 minutes after that it is gone, 29 minutes after it is not.
    expect(await t.adminUow.run((r) => r.admin.sessionByToken(token, min(58), IDLE_MS))).not.toBeNull();
    expect(await t.adminUow.run((r) => r.admin.sessionByToken(token, min(88), IDLE_MS))).toBeNull();
    // A gone session stays gone, and a refused look does not touch it.
    expect(await t.adminUow.run((r) => r.admin.sessionByToken(token, min(89), IDLE_MS))).toBeNull();
    expect(await t.owner`select last_seen_at from admin_sessions`).toEqual([{ last_seen_at: min(58) }]);
  });

  it("is gone at exactly idleMs idle, past its absolute expiry, and once revoked", async () => {
    const pk = await passkey();
    await session(sha(2), pk);
    expect(await t.adminUow.run((r) => r.admin.sessionByToken(sha(2), min(30), IDLE_MS))).toBeNull();
    const busy = await session(sha(3), pk);
    for (let m = 25; m < 12 * 60; m += 25) expect(await t.adminUow.run((r) => r.admin.sessionByToken(sha(3), min(m), IDLE_MS)), String(m)).not.toBeNull();
    expect(await t.adminUow.run((r) => r.admin.sessionByToken(sha(3), min(12 * 60), IDLE_MS))).toBeNull();
    const s4 = await session(sha(4), pk);
    expect(await t.adminUow.run((r) => r.admin.setSudo(s4, min(1)))).toBe(true);
    expect(await t.adminUow.run((r) => r.admin.sessionByToken(sha(4), min(2), IDLE_MS))).toMatchObject({ sudoAt: min(1) });
    expect(await t.adminUow.run((r) => r.admin.revokeSession(s4, min(3)))).toBe(true);
    expect(await t.adminUow.run((r) => r.admin.revokeSession(s4, min(3)))).toBe(false);
    expect(await t.adminUow.run((r) => r.admin.setSudo(s4, min(4)))).toBe(false);
    expect(await t.adminUow.run((r) => r.admin.sessionByToken(sha(4), min(4), IDLE_MS))).toBeNull();
    await session(sha(5), pk);
    // Every unrevoked session, the idle and expired ones too (sha(2), sha(3), sha(5)).
    expect(await t.adminUow.run((r) => r.admin.revokeSessionsOf(OWNER, min(5)))).toBe(3);
    expect(await t.adminUow.run((r) => r.admin.revokeSessionsOf(OWNER, min(5)))).toBe(0);
    expect(await t.adminUow.run((r) => r.admin.sessionByToken(sha(5), min(6), IDLE_MS))).toBeNull();
    expect(busy).toBeTypeOf("string");
    // Only hashes are stored, as bytea.
    expect((await t.owner<{ t: string }[]>`select pg_typeof(token_sha256)::text as t from admin_sessions limit 1`)[0]?.t).toBe("bytea");
  });
});

describe("AdminRepo: invites and challenges", () => {
  it("an invite is found while unused and unexpired, and used once", async () => {
    const id = newId();
    await t.adminUow.run(async (r) => {
      await r.admin.insertAdmin({ id, email: "new@settle.test", name: "New", role: "support", status: "invited", invitedBy: OWNER, createdAt: NOW });
      await r.admin.insertInvite({ tokenSha256: sha(8), adminId: id, expiresAt: min(60) });
    });
    expect(await t.adminUow.run((r) => r.admin.inviteByToken(sha(8), min(59)))).toEqual({ adminId: id, expiresAt: min(60) });
    expect(await t.adminUow.run((r) => r.admin.inviteByToken(sha(8), min(60)))).toBeNull();
    expect(await t.adminUow.run((r) => r.admin.useInvite(sha(8), min(60)))).toBe(false);
    expect(await t.adminUow.run((r) => r.admin.inviteByToken(sha(9), NOW))).toBeNull();
    expect(await t.adminUow.run((r) => r.admin.useInvite(sha(8), min(1)))).toBe(true);
    expect(await t.adminUow.run((r) => r.admin.useInvite(sha(8), min(2)))).toBe(false);
    expect(await t.adminUow.run((r) => r.admin.inviteByToken(sha(8), min(2)))).toBeNull();
  });

  it("a challenge is used once", async () => {
    const id = newId();
    await t.adminUow.run((r) => r.admin.insertChallenge({ id, purpose: "sudo", challenge: "c-1", adminId: OWNER, expiresAt: min(5) }));
    // Another purpose never takes it.
    expect(await t.adminUow.run((r) => r.admin.takeChallenge(id, "signin", min(1)))).toBeNull();
    expect(await t.adminUow.run((r) => r.admin.takeChallenge(id, "sudo", min(1)))).toEqual({ challenge: "c-1", adminId: OWNER });
    expect(await t.adminUow.run((r) => r.admin.takeChallenge(id, "sudo", min(1)))).toBeNull();
    const late = newId();
    await t.adminUow.run((r) => r.admin.insertChallenge({ id: late, purpose: "signin", challenge: "c-2", adminId: null, expiresAt: min(5) }));
    expect(await t.adminUow.run((r) => r.admin.takeChallenge(late, "signin", min(5)))).toBeNull();
    expect(await t.adminUow.run((r) => r.admin.takeChallenge("not-a-uuid", "signin", NOW))).toBeNull();
  });
});

describe("AdminRepo: purge and lock", () => {
  it("purges only what can never be used again, at most `limit` of each", async () => {
    const pk = await passkey();
    const live = await session(sha(1), pk);
    const revoked = await session(sha(2), pk);
    await session(sha(3), pk);
    await t.adminUow.run(async (r) => {
      await r.admin.revokeSession(revoked, NOW);
      await r.admin.insertInvite({ tokenSha256: sha(4), adminId: OWNER, expiresAt: min(60) });
      await r.admin.insertInvite({ tokenSha256: sha(5), adminId: OWNER, expiresAt: min(60) });
      await r.admin.useInvite(sha(5), NOW);
      await r.admin.insertInvite({ tokenSha256: sha(6), adminId: OWNER, expiresAt: min(1) });
      for (const [n, exp] of [[1, 5], [2, 5], [3, 1]] as const) {
        await r.admin.insertChallenge({ id: `0192f0a0-0000-7000-8000-00000000c00${n}`, purpose: "signin", challenge: `c-${n}`, adminId: null, expiresAt: min(exp) });
      }
      await r.admin.takeChallenge("0192f0a0-0000-7000-8000-00000000c002", "signin", NOW);
    });
    // At minute 2: session 2 revoked; invite 5 used and 6 expired; challenge 2 used and 3 expired.
    expect(await t.adminUow.run((r) => r.admin.purgeExpired(min(2), 1))).toEqual({ challenges: 1, sessions: 1, invites: 1 });
    expect(await t.adminUow.run((r) => r.admin.purgeExpired(min(2), 100))).toEqual({ challenges: 1, sessions: 0, invites: 1 });
    expect(await t.adminUow.run((r) => r.admin.purgeExpired(min(2), 0))).toEqual({ challenges: 0, sessions: 0, invites: 0 });
    expect((await t.owner<{ id: string }[]>`select id from webauthn_challenges`).map((r) => r.id)).toEqual(["0192f0a0-0000-7000-8000-00000000c001"]);
    expect((await t.owner<{ n: number }[]>`select count(*)::int as n from admin_sessions`)[0]?.n).toBe(2);
    expect(await t.adminUow.run((r) => r.admin.sessionByToken(sha(1), min(2), IDLE_MS))).toMatchObject({ id: live });
    expect(await t.adminUow.run((r) => r.admin.inviteByToken(sha(4), min(2)))).toMatchObject({ adminId: OWNER });
    // Past the absolute limit (12 h) a session goes too.
    expect(await t.adminUow.run((r) => r.admin.purgeExpired(min(12 * 60), 100))).toMatchObject({ sessions: 2 });
  });

  it("touchPasskey writes only a counter that increases, or zero over zero", async () => {
    const id = await passkey();
    expect(await t.adminUow.run((r) => r.admin.touchPasskey(id, 0, min(1)))).toBe(true);
    expect(await t.adminUow.run((r) => r.admin.touchPasskey(id, 5, min(2)))).toBe(true);
    expect(await t.adminUow.run((r) => r.admin.touchPasskey(id, 5, min(3)))).toBe(false);
    expect(await t.adminUow.run((r) => r.admin.touchPasskey(id, 4, min(3)))).toBe(false);
    expect(await t.adminUow.run((r) => r.admin.touchPasskey(id, 0, min(3)))).toBe(false);
    expect(await t.adminUow.run((r) => r.admin.passkeyByCredential("cred-a"))).toMatchObject({ signCount: 5, lastUsedAt: min(2) });
    expect(await t.adminUow.run((r) => r.admin.touchPasskey(newId(), 9, min(3)))).toBe(false);
  });

  it("revokes all of an admin's passkeys and retires their unused invites", async () => {
    await passkey(OWNER, "cred-a");
    await passkey(OWNER, "cred-b");
    await t.adminUow.run(async (r) => {
      await r.admin.insertInvite({ tokenSha256: sha(7), adminId: OWNER, expiresAt: min(60) });
      await r.admin.insertInvite({ tokenSha256: sha(8), adminId: OWNER, expiresAt: min(60) });
      expect(await r.admin.revokePasskeysOf(OWNER, min(1))).toBe(2);
      expect(await r.admin.revokePasskeysOf(OWNER, min(1))).toBe(0);
      expect(await r.admin.retireInvites(OWNER, min(1))).toBe(2);
      expect(await r.admin.retireInvites(OWNER, min(1))).toBe(0);
      expect(await r.admin.inviteByToken(sha(7), min(1))).toBeNull();
    });
    expect(await t.adminUow.run((r) => r.admin.livePasskeyCount(OWNER))).toBe(0);
  });

  it("concurrent purges skip each other's rows instead of waiting", async () => {
    await t.adminUow.run((r) => r.admin.insertChallenge({ id: "0192f0a0-0000-7000-8000-00000000c00a", purpose: "signin", challenge: "c", adminId: null, expiresAt: min(1) }));
    const other = await t.adminDb.$client.reserve();
    try {
      await other`begin`;
      await other`select id from webauthn_challenges for update`;
      // The row is held: a purge skips it at once rather than waiting.
      expect(await t.adminUow.run((r) => r.admin.purgeExpired(min(2), 10))).toMatchObject({ challenges: 0 });
      await other`rollback`;
    } finally {
      other.release();
    }
    expect(await t.adminUow.run((r) => r.admin.purgeExpired(min(2), 10))).toMatchObject({ challenges: 1 });
  });

  it("lockAdmin returns the admin and holds its row", async () => {
    await t.adminUow.run(async (r) => {
      expect(await r.admin.lockAdmin(OWNER)).toMatchObject({ id: OWNER, role: "owner" });
      expect(await r.admin.lockAdmin("nope")).toBeNull();
      expect(await r.admin.lockAdmin(newId())).toBeNull();
    });
    const held = await t.adminUow.run(async (r) => {
      await r.admin.lockAdmin(OWNER);
      return t.owner<{ id: string }[]>`select id from admins where id = ${OWNER} for update skip locked`;
    });
    expect(held).toEqual([]);
  });
});

describe("AdminRepo: notes", () => {
  it("lists a user's notes newest first", async () => {
    await t.adminUow.run(async (r) => {
      await r.admin.insertNote({ id: newId(), userId: ADA, adminId: OWNER, text: "first", createdAt: NOW });
      await r.admin.insertNote({ id: newId(), userId: ADA, adminId: OWNER, text: "second", createdAt: min(1) });
    });
    const notes = await t.adminUow.run((r) => r.admin.notesOf(ADA));
    expect(notes.map((n) => [n.text, n.adminId, n.createdAt])).toEqual([
      ["second", OWNER, min(1)],
      ["first", OWNER, NOW],
    ]);
  });

  it("the app login reaches none of it", async () => {
    await expect(t.uow.run((r) => r.admin.adminById(OWNER))).rejects.toThrow();
    await expect(t.uow.run((r) => r.admin.notesOf(ADA))).rejects.toThrow();
  });
});

describe("AdminRepo: unlockCodes", () => {
  it("deletes the user's contact, step-up and recovery code buckets, and nobody else's", async () => {
    const BOB = newId();
    const attempt = newId();
    await t.owner`insert into users (id, username, display_name) values (${BOB}, 'bob', 'Bob')`;
    await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA}), ('phone', '+2348011112222', ${ADA}), ('email', 'bob@example.com', ${BOB})`;
    await t.adminUow.run(async (r) => {
      await r.recovery.insertAttempt({ id: attempt, tokenSha256: "e".repeat(64), expiresAt: min(30), createdAt: NOW });
      await r.recovery.advanceAttempt(attempt, "bank", { step: "identity", userId: ADA });
    });
    const mine = ["code:contact:email:ada@example.com", "code:contact:phone:+2348011112222", `stepup:user:${ADA}`, `recovery:code:${attempt}`];
    const theirs = ["code:contact:email:bob@example.com", `stepup:user:${BOB}`, "route:cashout:user:x"];
    for (const bucket of [...mine, ...theirs]) await t.owner`insert into rate_events (bucket, at) values (${bucket}, ${NOW}), (${bucket}, ${NOW})`;
    expect(await t.adminUow.run((r) => r.admin.unlockCodes(ADA))).toBe(8);
    const left = await t.owner<{ bucket: string }[]>`select distinct bucket from rate_events order by bucket`;
    expect(left.map((x) => x.bucket)).toEqual([...theirs].sort());
    expect(await t.adminUow.run((r) => r.admin.unlockCodes(ADA))).toBe(0);
    expect(await t.adminUow.run((r) => r.admin.unlockCodes("nope"))).toBe(0);
  });
});
