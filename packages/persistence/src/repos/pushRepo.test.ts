import { newId } from "@settle/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDb } from "../test/harness.js";

const t = useTestDb();
const NOW = new Date("2026-12-22T10:00:00Z");
const later = (ms: number) => new Date(NOW.getTime() + ms);
const DAY = 86_400_000;
const endpoint = (n: string) => `https://fcm.googleapis.com/fcm/send/${n}`;
const KEYS = { p256dh: "p", auth: "a" };

let ada: string;
let bob: string;
let adaSession: string;
let bobSession: string;

async function session(userId: string, over: { expiresAt?: Date; revokedAt?: Date | null } = {}): Promise<string> {
  const id = newId();
  await t.owner`insert into sessions (id, user_id, token_sha256, user_agent, expires_at, revoked_at)
    values (${id}, ${userId}, ${id}, 'ua', ${over.expiresAt ?? later(30 * DAY)}, ${over.revokedAt ?? null})`;
  return id;
}

beforeEach(async () => {
  ada = newId();
  bob = newId();
  await t.owner`insert into users (id, username, display_name) values (${ada}, 'ada', 'Ada'), (${bob}, 'bob', 'Bob')`;
  adaSession = await session(ada);
  bobSession = await session(bob);
});

const save = (userId: string, sessionId: string, name: string, at = NOW, max = 10) =>
  t.uow.run((r) => r.push.save({ userId, sessionId, endpoint: endpoint(name), ...KEYS, now: at }, max));
const live = async (userId: string, at = NOW) => (await t.uow.run((r) => r.push.live(userId, at))).map((d) => d.endpoint);

describe("push subscriptions", () => {
  it("saves one per address, and saving it again changes nothing but its keys and time", async () => {
    await save(ada, adaSession, "one");
    await t.uow.run((r) => r.push.save({ userId: ada, sessionId: adaSession, endpoint: endpoint("one"), p256dh: "p2", auth: "a2", now: later(1) }, 10));
    const [device] = await t.uow.run((r) => r.push.live(ada, NOW));
    expect(device).toEqual({ id: expect.any(String), endpoint: endpoint("one"), p256dh: "p2", auth: "a2" });
    expect(await t.owner`select * from push_subscriptions`).toHaveLength(1);
  });

  it("a revoked or expired session gets no push", async () => {
    await save(ada, await session(ada, { revokedAt: NOW }), "revoked");
    await save(ada, await session(ada, { expiresAt: NOW }), "expired");
    expect(await live(ada)).toEqual([]);
    await save(ada, adaSession, "live");
    expect(await live(ada)).toEqual([endpoint("live")]);
    expect(await live(ada, later(31 * DAY))).toEqual([]);
    const [device] = await t.uow.run((r) => r.push.live(ada, NOW));
    expect(await t.uow.run((r) => r.push.liveOne(device?.id ?? "", ada, NOW))).toMatchObject({ endpoint: endpoint("live") });
    await t.owner`update sessions set revoked_at = ${NOW} where id = ${adaSession}`;
    expect(await t.uow.run((r) => r.push.liveOne(device?.id ?? "", ada, NOW))).toBeNull();
  });

  it("registering an endpoint that belongs to someone else moves it to the new session", async () => {
    await save(ada, adaSession, "shared");
    const [before] = await t.uow.run((r) => r.push.live(ada, NOW));
    await save(bob, bobSession, "shared", later(1));
    expect(await live(ada)).toEqual([]);
    expect(await live(bob)).toEqual([endpoint("shared")]);
    // A send already queued for the first person finds nothing.
    expect(await t.uow.run((r) => r.push.liveOne(before?.id ?? "", ada, NOW))).toBeNull();
  });

  it("keeps one address per sign-in, so one sign-in never pushes the person's other devices out", async () => {
    await save(ada, await session(ada), "phone", NOW, 3);
    for (let i = 0; i < 5; i++) await save(ada, adaSession, `again${i}`, later(i + 1), 3);
    expect((await live(ada)).sort()).toEqual([endpoint("again4"), endpoint("phone")]);
    // Another sign-in's row is left alone.
    await save(bob, bobSession, "bobs");
    expect(await live(bob)).toEqual([endpoint("bobs")]);
  });

  it("keeps one address when two saves of one sign-in arrive at once", async () => {
    for (let round = 0; round < 5; round++) {
      await Promise.all([save(ada, adaSession, `a${round}`), save(ada, adaSession, `b${round}`), save(ada, adaSession, `c${round}`)]);
      expect(await live(ada), `round ${round}`).toHaveLength(1);
    }
  });

  it("keeps only the newest few per person", async () => {
    for (let i = 0; i < 5; i++) await save(ada, await session(ada), `d${i}`, later(i), 3);
    await save(bob, bobSession, "other", NOW, 3);
    expect((await live(ada)).sort()).toEqual([endpoint("d2"), endpoint("d3"), endpoint("d4")]);
    expect(await live(bob)).toEqual([endpoint("other")]);
  });

  it("never drops a live device to make room while dead sessions' rows are still there", async () => {
    await save(ada, adaSession, "phone", NOW, 3);
    for (let i = 0; i < 3; i++) await save(ada, await session(ada), `old${i}`, later(i + 1), 3 + i);
    await t.owner`update sessions set revoked_at = ${NOW} where user_id = ${ada} and id <> ${adaSession}`;
    await save(ada, await session(ada), "laptop", later(10), 3);
    expect((await live(ada)).sort()).toEqual([endpoint("laptop"), endpoint("phone")]);
    expect(await t.owner`select 1 from push_subscriptions where user_id = ${ada}`).toHaveLength(2);
  });

  it("removes only the person's own, one address or one session's", async () => {
    await save(ada, adaSession, "one");
    await save(bob, bobSession, "two");
    await t.uow.run((r) => r.push.remove(bob, endpoint("one")));
    expect(await live(ada)).toEqual([endpoint("one")]);
    await t.uow.run((r) => r.push.remove(ada, endpoint("one")));
    expect(await live(ada)).toEqual([]);
    expect(await t.uow.run((r) => r.push.endpointsOfSession(bobSession))).toEqual([endpoint("two")]);
    await t.uow.run((r) => r.push.removeOfSession(bobSession));
    expect(await live(bob)).toEqual([]);
    await save(ada, adaSession, "three");
    const [device] = await t.uow.run((r) => r.push.live(ada, NOW));
    await t.uow.run((r) => r.push.removeById(device?.id ?? ""));
    expect(await live(ada)).toEqual([]);
  });

  it("a session that retention purges takes its subscriptions with it", async () => {
    await save(ada, adaSession, "one");
    await t.owner`update sessions set revoked_at = ${new Date("2026-01-01T00:00:00Z")} where id = ${adaSession}`;
    expect(await t.uow.run((r) => r.ops.purgeBatch("sessions", NOW, 100))).toBe(1);
    expect(await t.owner`select * from push_subscriptions`).toHaveLength(0);
  });

  it("a sign-in's push leaves out every session of the device it is about", async () => {
    const [theirs, mine] = ["a".repeat(64), "b".repeat(64)];
    const [announced, second, other] = [await session(ada), await session(ada), await session(ada)];
    await t.owner`update sessions set device_sha256 = ${theirs} where id in (${announced}, ${second})`;
    await t.owner`update sessions set device_sha256 = ${mine} where id = ${other}`;
    await save(ada, announced, "announced");
    await save(ada, second, "second");
    await save(ada, other, "other", later(1));
    // Signed in before devices were recorded: still told.
    await save(ada, adaSession, "old", later(2));
    const except = { sessionId: announced, deviceSha256: theirs };
    const devices = await t.uow.run((r) => r.push.live(ada, NOW, except));
    expect(devices.map((d) => d.endpoint)).toEqual([endpoint("other"), endpoint("old")]);
    const all = await t.uow.run((r) => r.push.live(ada, NOW));
    const idOf = (name: string) => all.find((d) => d.endpoint === endpoint(name))?.id ?? "";
    expect(await t.uow.run((r) => r.push.liveOne(idOf("second"), ada, NOW, except))).toBeNull();
    expect(await t.uow.run((r) => r.push.liveOne(idOf("old"), ada, NOW, except))).not.toBeNull();
  });

  it("the app role may not rewrite whose address a row is, only move it whole", async () => {
    await save(ada, adaSession, "one");
    await expect(t.db.$client`update push_subscriptions set endpoint = 'x'`).rejects.toMatchObject({ code: "42501" });
    await expect(t.db.$client`truncate push_subscriptions`).rejects.toMatchObject({ code: "42501" });
    const [grants] = await t.owner<{ n: number }[]>`
      select count(*)::int as n from information_schema.role_table_grants where grantee = 'PUBLIC' and table_name = 'push_subscriptions'`;
    expect(grants?.n).toBe(0);
  });
});
