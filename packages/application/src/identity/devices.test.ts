import { createFakeBanks, createFakeNotifier, createFakePush, FixedClock, type FakeNotifier } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { Logger, UnitOfWork } from "@settle/ports";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { notMeToken } from "../compliance/notices.js";
import { deliverPush } from "../notify/push.js";
import { NOTIFY_PUSH, parsePushPayload, type PushPayload } from "../notify/pushQueue.js";
import { savePushSubscription } from "../notify/push.js";
import { notMe } from "../recovery/notMe.js";
import { NOTIFY_SECURITY } from "../transfers/withdrawAddresses.js";
import { requestCode, verifyCode, type Contact, type IdentityDeps } from "./codes.js";
import { deviceToken, isDeviceToken, newDeviceToken, notMeDevice, signInNotice } from "./devices.js";
import { resolveSession, revokeSession } from "./sessions.js";
import { signUp } from "./signup.js";

const t = useTestDb();
const SECRET = "not-me-token-secret-0123456789abcdef";
const NOW = new Date("2026-12-22T20:40:00Z");
const EMAIL: Contact = { kind: "email", value: "ada@example.com" };
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const CHROME = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const KEYS = { p256dh: `B${"a".repeat(86)}`, auth: "a".repeat(22) };

const random = {
  bytes: (n: number) => new Uint8Array(randomBytes(n)),
  digits: (n: number) => Array.from({ length: n }, () => String(randomInt(10))).join(""),
};
/** One browser: the value of its `settle_device` cookie. */
const browser = () => newDeviceToken(random);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

let clock: FixedClock;
let notifier: FakeNotifier;
let logs: Array<{ event: string } & Record<string, unknown>>;
let log: Logger;
let deps: IdentityDeps;

beforeEach(async () => {
  clock = new FixedClock(NOW);
  notifier = createFakeNotifier();
  logs = [];
  log = {
    info: (event, fields) => void logs.push({ event, ...fields }),
    warn: (event, fields) => void logs.push({ event, ...fields }),
    error: (event, fields) => void logs.push({ event, ...fields }),
    child: () => log,
  };
  deps = { uow: t.uow, clock, random, notifier, pepper: "test-pepper", notMeTokenSecret: SECRET, logger: log };
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada'), (${BOB}, 'bob', 'Bob')`;
  await t.owner`insert into contacts (kind, value, user_id) values ('email', ${EMAIL.value}, ${ADA}), ('email', 'bob@example.com', ${BOB})`;
});

let ip = 0;
async function code(contact: Contact): Promise<string> {
  ip += 1;
  expect((await requestCode(deps, { contact, ip: `10.0.${ip >> 8}.${ip % 256}` })).kind).toBe("ok");
  const c = await notifier.lastCode(contact.value);
  if (!c) throw new Error("no code");
  // Three codes per contact per 15 minutes: each sign-in is its own quarter hour.
  return c;
}

/** A sign-in of `contact` on the browser holding `device`: the session token and its id. */
async function signIn(device: string, contact: Contact = EMAIL, userAgent = CHROME): Promise<{ token: string; sessionId: string; userId: string }> {
  clock.advance(16 * 60_000);
  const r = await verifyCode(deps, { contact, code: await code(contact), ip: "1.1.1.1", userAgent, device });
  if (r.kind !== "ok" || r.value.kind !== "session") throw new Error(`no session: ${JSON.stringify(r)}`);
  const [row] = await t.owner<{ id: string }[]>`select id from sessions where token_sha256 = ${sha(r.value.token)}`;
  return { token: r.value.token, userId: r.value.userId, sessionId: row?.id ?? "" };
}

const notices = () =>
  t.owner<{ topic: string; key: string; payload: Record<string, unknown> }[]>`
    select topic, key, payload from outbox where topic in (${NOTIFY_SECURITY}, ${NOTIFY_PUSH}) order by created_at, key`;
const devices = (userId = ADA) => t.owner<{ device_sha256: string }[]>`select device_sha256 from user_devices where user_id = ${userId}`;
const subscribe = (sessionId: string, name: string, userId = ADA) =>
  savePushSubscription({ uow: t.uow, clock }, userId, sessionId, { endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, ...KEYS });
const live = (token: string) => resolveSession(deps, token);

/** Runs every queued push job once, fan-out first: the messages handed to the push service. */
async function pushes(): Promise<Array<{ url: string; title: string; body: string; endpoint: string }>> {
  const sent: Array<{ url: string; title: string; body: string; endpoint: string }> = [];
  const sender = createFakePush();
  const done = new Set<string>();
  for (;;) {
    const next = (await notices()).find((m) => m.topic === NOTIFY_PUSH && !done.has(m.key));
    if (!next) break;
    done.add(next.key);
    const payload = parsePushPayload(next.payload) as PushPayload;
    await deliverPush(
      {
        uow: t.uow,
        clock,
        webOrigin: "https://app.settle.test",
        siteOrigin: "https://settle.test",
        notMeTokenSecret: SECRET,
        push: {
          send: async (to, m) => {
            sent.push({ url: m.url, title: m.title, body: m.body, endpoint: to.endpoint });
            return sender.send(to, m);
          },
        },
      },
      payload,
    );
  }
  return sent;
}

describe("sign-in notices", () => {
  it("the first device of an account sends nothing", async () => {
    const device = browser();
    await signIn(device);
    expect(await notices()).toEqual([]);
    // Only the hash is kept.
    expect(await devices()).toEqual([{ device_sha256: sha(device) }]);
  });

  it("an account with no device rows yet sends nothing", async () => {
    // Signed in before devices were recorded: a live session with push on, and no row.
    const old = await signIn(browser());
    await t.owner`delete from user_devices`;
    await subscribe(old.sessionId, "old");
    await signIn(browser());
    expect(await notices()).toEqual([]);
    expect(await devices()).toHaveLength(1);
  });

  it("a second device sends email and push, and the push skips the new session itself", async () => {
    const first = await signIn(browser());
    await subscribe(first.sessionId, "first");
    const second = await signIn(browser());
    // The new session has push on by the time the worker fans out.
    await subscribe(second.sessionId, "second");

    expect(await notices()).toEqual([
      { topic: NOTIFY_PUSH, key: `new_device:${second.sessionId}`, payload: expect.objectContaining({ event: "new_device", userId: ADA, subjectId: second.sessionId }) },
      { topic: NOTIFY_SECURITY, key: `new_sign_in:${second.sessionId}`, payload: { template: "new_sign_in", sessionId: second.sessionId, channel: "email" } },
    ]);
    // Ids only: the token is nowhere in the outbox, and only its hash is on the session.
    const token = deviceToken(SECRET, second.sessionId);
    expect(JSON.stringify(await notices())).not.toContain(token);
    const rows = await t.owner<{ id: string; not_me_sha256: string | null }[]>`select id, not_me_sha256 from sessions order by created_at`;
    expect(rows).toEqual([
      { id: first.sessionId, not_me_sha256: null },
      { id: second.sessionId, not_me_sha256: sha(token) },
    ]);

    const sent = await pushes();
    expect(sent).toEqual([
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/first",
        url: `https://app.settle.test/not-me/device?t=${token}`,
        title: "New sign-in on Chrome on Android",
        // 21:40 UTC+1, a quarter hour and a bit after NOW for each of the two sign-ins.
        body: "At 22:12, Lagos time. If this wasn't you, tap to sign it out.",
      },
    ]);
    expect(await signInNotice(deps, second.sessionId)).toEqual({
      ok: true,
      recipients: [EMAIL],
      data: { device: "Chrome on Android", at: clock.now().toISOString(), token },
    });
  });

  it("the same browser signing in again sends nothing", async () => {
    const device = browser();
    await signIn(browser());
    await signIn(device);
    await t.owner`delete from outbox`;
    await signIn(device);
    expect(await notices()).toEqual([]);
  });

  it("two sign-ins at once from one browser send one notice", async () => {
    await signIn(browser());
    const phone: Contact = { kind: "phone", value: "+2348012345678" };
    await t.owner`insert into contacts (kind, value, user_id) values ('phone', ${phone.value}, ${ADA})`;
    clock.advance(16 * 60_000);
    const [a, b] = [await code(EMAIL), await code(phone)];
    const device = browser();
    const results = await Promise.all(
      [{ contact: EMAIL, code: a }, { contact: phone, code: b }].map((i) => verifyCode(deps, { ...i, ip: "1.1.1.1", userAgent: CHROME, device })),
    );
    expect(results.map((r) => r.kind)).toEqual(["ok", "ok"]);
    expect((await notices()).filter((m) => m.topic === NOTIFY_SECURITY)).toHaveLength(1);
    expect(await devices()).toHaveLength(2);
  });

  it("one browser used by two people is new for each", async () => {
    const shared = browser();
    const bob: Contact = { kind: "email", value: "bob@example.com" };
    await signIn(browser());
    await signIn(browser(), bob);
    await signIn(shared);
    await signIn(shared, bob);
    expect((await notices()).filter((m) => m.topic === NOTIFY_SECURITY)).toHaveLength(2);
    expect(await devices(BOB)).toContainEqual({ device_sha256: sha(shared) });
  });

  it("sign-up sends nothing and its browser is known from then on", async () => {
    const contact: Contact = { kind: "email", value: "new@example.com" };
    const device = browser();
    clock.advance(16 * 60_000);
    const r = await verifyCode(deps, { contact, code: await code(contact), ip: "1.1.1.1", userAgent: CHROME, device });
    if (r.kind !== "ok" || r.value.kind !== "signup") throw new Error("expected ticket");
    // A code is not a sign-in: nothing is recorded until the account exists.
    expect(await t.owner`select 1 from user_devices`).toHaveLength(0);
    const made = await signUp({ uow: t.uow, clock, random, banks: createFakeBanks() }, { ticket: r.value.ticket, username: "newton", bankCode: "058", accountNumber: "0123456789", ip: "1.1.1.1", userAgent: CHROME, device });
    if (made.kind !== "ok") throw new Error("no account");
    expect(await devices(made.value.userId)).toEqual([{ device_sha256: sha(device) }]);
    await signIn(device, contact);
    expect(await notices()).toEqual([]);
  });

  it("without the link secret the push still goes, and no email that could not carry its link", async () => {
    const first = await signIn(browser());
    await subscribe(first.sessionId, "first");
    deps = { ...deps, notMeTokenSecret: undefined };
    await signIn(browser());
    expect((await notices()).map((m) => m.topic)).toEqual([NOTIFY_PUSH]);
    expect(logs.map((l) => l.event)).toContain("signin.notice_no_secret");
  });

  it("a device token is 43 base64url characters and nothing else counts", () => {
    expect(isDeviceToken(browser())).toBe(true);
    for (const bad of [undefined, "", "abc", "a".repeat(44), "a".repeat(5000), `${"a".repeat(42)}!`, `${"a".repeat(42)} `]) expect(isDeviceToken(bad)).toBe(false);
  });
});

describe("forgotten devices", () => {
  const forget = async (device: string) => t.uow.run((r) => r.identity.forgetDevice(ADA, sha(device), clock.now()));
  const announcements = async () => (await notices()).filter((m) => m.topic === NOTIFY_SECURITY).length;

  it("a forgotten device is announced, even as the account's only one, and signing in clears the mark", async () => {
    const device = browser();
    await signIn(device);
    await forget(device);
    await signIn(device);
    expect(await announcements()).toBe(1);
    await t.owner`delete from outbox`;
    await signIn(device);
    expect(await announcements()).toBe(0);
    expect(await t.owner`select 1 from user_devices where forgotten_at is not null`).toHaveLength(0);
  });

  it("another device is not the account's first while a forgotten one is on record", async () => {
    const old = browser();
    await signIn(old);
    await forget(old);
    await signIn(browser());
    expect(await announcements()).toBe(1);
  });

  it("a sign-in that fails leaves no device row and no notice", async () => {
    await signIn(browser());
    const device = browser();
    clock.advance(16 * 60_000);
    const c = await code(EMAIL);
    // The last thing the sign-in's transaction does: queueing the email.
    const failing: IdentityDeps = {
      ...deps,
      uow: {
        run: (fn) =>
          t.uow.run((r) =>
            fn({
              ...r,
              outbox: {
                ...r.outbox,
                enqueue: async (m) => {
                  if (m.topic === NOTIFY_SECURITY) throw new Error("outbox down");
                  return r.outbox.enqueue(m);
                },
              },
            }),
          ),
      },
    };
    await expect(verifyCode(failing, { contact: EMAIL, code: c, ip: "1.1.1.1", userAgent: CHROME, device })).rejects.toThrow("outbox down");
    expect(await devices()).toHaveLength(1);
    expect(await notices()).toEqual([]);
    expect(await t.owner`select 1 from sessions`).toHaveLength(1);
  });
});

describe("not-me for a device", () => {
  const press = (token: string, uow = t.uow) => notMeDevice({ uow, clock, log }, { token });
  const state = (o: Awaited<ReturnType<typeof press>>) => (o.kind === "rejected" ? o.message : o.kind);
  const signedOut = { kind: "ok", value: { signedOut: true } };
  const subscriptions = async () => (await t.owner<{ endpoint: string }[]>`select endpoint from push_subscriptions order by endpoint`).map((p) => p.endpoint.split("/").at(-1));
  const announcedFor = async (sessionId: string) => (await notices()).some((m) => m.key === `new_sign_in:${sessionId}`);

  /** Ada on two devices, then a third, unknown one. All have push on. */
  async function intruder() {
    const phone = browser();
    const laptop = browser();
    const theirs = browser();
    const a = await signIn(phone);
    const b = await signIn(laptop);
    const c = await signIn(theirs);
    for (const [s, name] of [[a, "a"], [b, "b"], [c, "c"]] as const) await subscribe(s.sessionId, name);
    return { a, b, c, theirs, token: deviceToken(SECRET, c.sessionId) };
  }

  /** `t.uow`, held once inside a transaction right after `repo.method` answers, until released. */
  function heldAfter(repo: "identity" | "accounts", method: string) {
    let reached!: () => void;
    let release!: () => void;
    const at = new Promise<void>((r) => (reached = r));
    const gate = new Promise<void>((r) => (release = r));
    const uow: UnitOfWork = {
      run: (fn) =>
        t.uow.run((r) => {
          const inner = r[repo] as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
          const held = async (...a: unknown[]) => {
            const out = await inner[method]?.(...a);
            reached();
            await gate;
            return out;
          };
          return fn({ ...r, [repo]: { ...inner, [method]: held } });
        }),
    };
    return { uow, at, release };
  }
  const moment = () => new Promise((r) => setTimeout(r, 300));

  it("the token signs out every sign-in from that device and no other, and their push stops", async () => {
    const { a, b, c, theirs, token } = await intruder();
    // Again from the same browser: known by now, so not announced, and it has no link of its own.
    const d = await signIn(theirs);
    await subscribe(d.sessionId, "d");
    expect(await announcedFor(d.sessionId)).toBe(false);

    expect(await press(token)).toEqual(signedOut);
    expect([await live(c.token), await live(d.token)]).toEqual([null, null]);
    expect(await live(a.token)).not.toBeNull();
    expect(await live(b.token)).not.toBeNull();
    expect(await subscriptions()).toEqual(["a", "b"]);
    // Money is not frozen: this is one device, not the account.
    expect((await t.owner<{ frozen_at: Date | null }[]>`select frozen_at from users where id = ${ADA}`)[0]?.frozen_at).toBeNull();

    const again = await press(token);
    expect(again).toMatchObject({ kind: "rejected", code: "NOT_ME_USED" });
    expect(state(again)).toBe("That device is already signed out.");
    expect(await live(a.token)).not.toBeNull();
  });

  it("the named session being over does not decide: a later one from the device is still signed out", async () => {
    for (const over of ["signed out", "expired"] as const) {
      const { c, theirs, token } = await intruder();
      const d = await signIn(theirs);
      if (over === "signed out") await revokeSession(deps, c.sessionId);
      else await t.owner`update sessions set expires_at = ${clock.now()} where id = ${c.sessionId}`;
      expect(await press(token), over).toEqual(signedOut);
      expect(await live(d.token), over).toBeNull();
      await t.owner`delete from outbox`;
    }
  });

  it("another person on the same browser is untouched", async () => {
    const { theirs, token } = await intruder();
    const bob: Contact = { kind: "email", value: "bob@example.com" };
    const his = await signIn(theirs, bob);
    await subscribe(his.sessionId, "bob", BOB);
    expect(await press(token)).toEqual(signedOut);
    expect(await live(his.token)).not.toBeNull();
    expect(await subscriptions()).toContain("bob");
    expect(await t.owner`select 1 from user_devices where user_id = ${BOB} and forgotten_at is null`).toHaveLength(1);
  });

  it("a sign-in that began before the press is signed out by it", async () => {
    const { theirs, token } = await intruder();
    clock.advance(16 * 60_000);
    const c = await code(EMAIL);
    const held = heldAfter("identity", "findUserIdByContact");
    const signing = verifyCode({ ...deps, uow: held.uow }, { contact: EMAIL, code: c, ip: "1.1.1.1", userAgent: CHROME, device: theirs });
    await held.at;
    const pressing = press(token);
    await moment();
    held.release();
    const [r, p] = await Promise.all([signing, pressing]);
    expect(p).toEqual(signedOut);
    if (r.kind !== "ok" || r.value.kind !== "session") throw new Error("expected a session");
    expect(await live(r.value.token)).toBeNull();
  });

  it("a sign-in that began during the press waits for it and is announced", async () => {
    const { theirs, token } = await intruder();
    clock.advance(16 * 60_000);
    const c = await code(EMAIL);
    const held = heldAfter("accounts", "lockCashoutProfile");
    const pressing = press(token, held.uow);
    await held.at;
    const signing = verifyCode(deps, { contact: EMAIL, code: c, ip: "1.1.1.1", userAgent: CHROME, device: theirs });
    await moment();
    held.release();
    const [p, r] = await Promise.all([pressing, signing]);
    expect(p).toEqual(signedOut);
    if (r.kind !== "ok" || r.value.kind !== "session") throw new Error("expected a session");
    expect(await live(r.value.token)).not.toBeNull();
    const [row] = await t.owner<{ id: string }[]>`select id from sessions where token_sha256 = ${sha(r.value.token)}`;
    expect(await announcedFor(row?.id ?? "")).toBe(true);
  });

  it("the push never reaches a second session on the reported device", async () => {
    const first = await signIn(browser());
    await subscribe(first.sessionId, "first");
    const theirs = browser();
    const a = await signIn(theirs);
    const b = await signIn(theirs);
    await subscribe(a.sessionId, "theirs-a");
    await subscribe(b.sessionId, "theirs-b");
    expect((await pushes()).map((m) => m.endpoint.split("/").at(-1))).toEqual(["first"]);
  });

  it("signing straight out does not silence the push; the owner's press does", async () => {
    const first = await signIn(browser());
    await subscribe(first.sessionId, "first");
    const quick = await signIn(browser());
    await revokeSession(deps, quick.sessionId);
    expect((await pushes()).map((m) => m.url)).toEqual([`https://app.settle.test/not-me/device?t=${deviceToken(SECRET, quick.sessionId)}`]);
    await press(deviceToken(SECRET, quick.sessionId));
    expect(await pushes()).toEqual([]);
  });

  it("two presses at once: one signs out, the other says it already was", async () => {
    const { token } = await intruder();
    const both = await Promise.all([press(token), press(token)]);
    expect(both.map((o) => o.kind).sort()).toEqual(["ok", "rejected"]);
  });

  it("a session that ended is already signed out, and an unknown token is no link", async () => {
    const { c, token } = await intruder();
    clock.advance(31 * 86_400_000);
    expect(await live(c.token)).toBeNull();
    expect(state(await press(token))).toBe("That device is already signed out.");
    for (const bad of ["", "x".repeat(43), "x".repeat(5000)]) expect(state(await press(bad))).toContain("This link has expired.");
  });

  it("the device that was signed out is new again", async () => {
    const { theirs, token } = await intruder();
    await press(token);
    await t.owner`delete from outbox`;
    await signIn(theirs);
    expect((await notices()).filter((m) => m.topic === NOTIFY_SECURITY)).toHaveLength(1);
  });

  it("a press on a device already signed out still forgets it", async () => {
    const { c, theirs, token } = await intruder();
    await revokeSession(deps, c.sessionId);
    expect(state(await press(token))).toBe("That device is already signed out.");
    await t.owner`delete from outbox`;
    const next = await signIn(theirs);
    expect(await announcedFor(next.sessionId)).toBe(true);
  });

  it("a contact-change token is refused here and the reverse", async () => {
    const { c, token } = await intruder();
    const changeId = "0192f0a0-0000-7000-8000-0000000000c1";
    const contactToken = notMeToken(SECRET, changeId);
    await t.uow.run((r) =>
      r.recovery.insertContactChange({
        id: changeId,
        userId: ADA,
        attemptId: "0192f0a0-0000-7000-8000-0000000000c2",
        oldContacts: [EMAIL],
        newContact: { kind: "email", value: "new@example.net" },
        notMeTokenSha256: sha(contactToken),
        notMeExpiresAt: new Date(clock.now().getTime() + 86_400_000),
        holdUntil: new Date(clock.now().getTime() + 86_400_000),
        createdAt: clock.now(),
      }),
    );
    expect(state(await press(contactToken))).toContain("This link has expired.");
    expect(await notMe({ uow: t.uow, clock, log }, { token })).toMatchObject({ kind: "rejected", code: "NOT_ME_USED", message: expect.stringContaining("This link has expired.") });
    expect(await live(c.token)).not.toBeNull();
  });

  it("the token never reaches a log", async () => {
    const { c, token } = await intruder();
    await pushes();
    await press(token);
    await press(token);
    await press(`${token}x`);
    expect(logs.length).toBeGreaterThan(0);
    const written = JSON.stringify(logs);
    for (const secret of [token, sha(token)]) expect(written).not.toContain(secret);
    expect(written).toContain(c.sessionId);
  });
});
