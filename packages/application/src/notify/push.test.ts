import { newId, ok, parseUsd, rejected, unknown as unknownOutcome, type Outcome } from "@settle/contracts";
import { createFakePush, FixedClock, type FakePush } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { PushSender } from "@settle/ports";
import { depositEntry, holder, userAvailable } from "@settle/domain";
import { beforeEach, describe, expect, it } from "vitest";
import { deliverPush, pushDevicesHere, removePushSubscription, savePushSubscription } from "./push.js";
import { enqueuePush, NOTIFY_PUSH, parsePushPayload, type PushPayload } from "./pushQueue.js";
import { notePushLimitNear } from "./pushLimit.js";
import { setNotificationPrefs } from "./prefs.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
// 11:00 in Lagos.
const NOW = new Date("2026-12-22T10:00:00Z");
const later = (s: number) => new Date(NOW.getTime() + s * 1000);
const endpoint = (n: string) => `https://fcm.googleapis.com/fcm/send/${n}`;
const KEYS = { p256dh: `B${"a".repeat(86)}`, auth: "a".repeat(22) };

let clock: FixedClock;
let sender: FakePush;
let adaSession: string;
let bobSession: string;

async function session(userId: string): Promise<string> {
  const id = newId();
  await t.owner`insert into sessions (id, user_id, token_sha256, user_agent, expires_at) values (${id}, ${userId}, ${id}, 'ua', ${later(30 * 86400)})`;
  return id;
}
const subscribe = (userId: string, sessionId: string, name: string) =>
  savePushSubscription({ uow: t.uow, clock }, userId, sessionId, { endpoint: endpoint(name), ...KEYS });
const deps = (push: PushSender | null = sender) => ({ uow: t.uow, clock, push: push ?? undefined, webOrigin: "https://app.settle.test", siteOrigin: "https://settle.test" });
const queued = () => t.owner<{ key: string; payload: PushPayload }[]>`select key, payload from outbox where topic = ${NOTIFY_PUSH} order by created_at, key`;
const enqueue = (event: PushPayload["event"], subjectId: string, userId = ADA) => t.uow.run((r) => enqueuePush(r, { event, userId, subjectId, now: clock.now() }));

/** Runs every queued push job once, fan-out first, and says what each came to. */
async function run(push: PushSender | null = sender): Promise<string[]> {
  const done = new Set<string>();
  const results: string[] = [];
  for (;;) {
    const next = (await queued()).find((m) => !done.has(m.key));
    if (!next) return results;
    done.add(next.key);
    const r = await deliverPush(deps(push), nn(parsePushPayload(next.payload)));
    results.push(r.do === "retry" ? "retry" : (r.skipped ?? "done"));
  }
}
function nn<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("missing");
  return v;
}
const only = async () => {
  const sent = await sender.sent();
  expect(sent).toHaveLength(1);
  return nn(sent[0]);
};

async function receipt(o: { userId?: string; payer?: string | null; note?: string | null; amount?: string } = {}): Promise<string> {
  const userId = o.userId ?? ADA;
  const depositId = newId();
  const amount = parseUsd(o.amount ?? "400");
  const txHash = `0x${depositId.replace(/-/g, "").padEnd(64, "0")}`;
  await t.uow.run(async (r) => {
    await r.ledger.ensureAccount(userAvailable(userId), "user_available");
    await r.ledger.ensureAccount(holder("fake", "acct", "USDC"), "holder");
    await r.ledger.post(depositEntry({ userId, provider: "fake", providerAccountId: "acct", asset: "USDC", chain: "base", txHash, logIndex: 0, amount }));
  });
  await t.owner`insert into deposits (id, user_id, chain, tx_hash, log_index, asset, token_contract, raw_amount, amount, to_address, status, created_at, entry_key)
    values (${depositId}, ${userId}, 'base', ${txHash}, 0, 'USDC', 'x', ${amount.toString()}, ${amount.toString()}, 'to', 'credited', ${NOW}, ${`deposit:base:${txHash}:0`})`;
  let linkId: string | null = null;
  let intentId: string | null = null;
  if (o.note) {
    linkId = newId();
    intentId = newId();
    await t.owner`insert into payment_links (id, user_id, slug, note, status) values (${linkId}, ${userId}, ${linkId.replace(/-/g, "").slice(-8)}, ${o.note}, 'open')`;
    await t.owner`insert into payer_intents (id, user_id, link_id, payer_name, amount, expires_at) values (${intentId}, ${userId}, ${linkId}, 'x', ${amount.toString()}, ${later(3600)})`;
  }
  await t.uow.run((r) =>
    r.deposits.insertReceipt({ id: newId(), serial: "STL-4Q7K-2291", depositId, userId, linkId, intentId, payerName: o.payer === undefined ? "Hans Becker" : o.payer, amount, createdAt: NOW }),
  );
  return depositId;
}

beforeEach(async () => {
  clock = new FixedClock(NOW);
  sender = createFakePush();
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada Okonkwo'), (${BOB}, 'bob', 'Tunde')`;
  adaSession = await session(ADA);
  bobSession = await session(BOB);
});

describe("enqueuePush", () => {
  it("queues ids only, once, and only for someone with push on", async () => {
    await enqueue("paid", "d1");
    expect(await queued()).toEqual([]);
    await subscribe(ADA, adaSession, "one");
    await enqueue("paid", "d1");
    await enqueue("paid", "d1");
    expect(await queued()).toEqual([{ key: "paid:d1", payload: { event: "paid", userId: ADA, subjectId: "d1", at: NOW.toISOString() } }]);
  });

  it("a payload that is not one of ours parses to nothing", () => {
    for (const bad of [null, {}, { event: "nope", userId: ADA, subjectId: "x", at: NOW.toISOString() }, { event: "paid", userId: ADA, at: NOW.toISOString() }, { event: "paid", userId: ADA, subjectId: "x", at: "soon" }]) {
      expect(parsePushPayload(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("subscriptions", () => {
  it("refuses an address that is not a push service", async () => {
    for (const bad of ["https://10.0.0.1/x", "https://api:4000/x", "http://fcm.googleapis.com/x"]) {
      expect(await savePushSubscription({ uow: t.uow, clock }, ADA, adaSession, { endpoint: bad, ...KEYS })).toBe(false);
    }
    expect(await t.owner`select * from push_subscriptions`).toHaveLength(0);
  });

  it("caps each person at ten and says which address a session holds, by hash", async () => {
    const sessions: string[] = [];
    for (let i = 0; i < 12; i++) {
      clock.advance(1000);
      sessions.push(await session(ADA));
      expect(await subscribe(ADA, sessions[i] as string, `d${i}`)).toBe(true);
    }
    expect(await t.owner`select 1 from push_subscriptions`).toHaveLength(10);
    const here = (i: number) => pushDevicesHere({ uow: t.uow }, sessions[i] as string);
    expect(await here(0)).toEqual([]);
    const [last] = await here(11);
    expect(last).toMatch(/^[0-9a-f]{64}$/);
    expect(await pushDevicesHere({ uow: t.uow }, bobSession)).toEqual([]);
    await removePushSubscription({ uow: t.uow }, BOB, endpoint("d11"));
    expect(await here(11)).toEqual([last]);
    await removePushSubscription({ uow: t.uow }, ADA, endpoint("d11"));
    expect(await here(11)).toEqual([]);
  });
});

describe("deliverPush", () => {
  beforeEach(async () => {
    await subscribe(ADA, adaSession, "one");
  });

  it("paid: sends what the receipt says now", async () => {
    await enqueue("paid", await receipt({ note: "Logo design" }));
    expect(await run()).toEqual(["done", "done"]);
    expect(await only()).toMatchObject({
      endpoint: endpoint("one"),
      title: "Hans Becker paid you $400.00",
      body: "For Logo design. It's in your balance now.",
      url: "https://app.settle.test/r/STL-4Q7K-2291",
      urgency: "high",
      ttlSeconds: 86400,
    });
  });

  it("hidden amounts are read when sending", async () => {
    await enqueue("paid", await receipt());
    await setNotificationPrefs({ uow: t.uow, clock }, ADA, { hideAmounts: true });
    await run();
    expect(await only()).toMatchObject({ title: "You got paid", body: "Open Settle to see who and how much." });
  });

  it("received: the sender's name and username", async () => {
    const depositId = await receipt({ payer: "Tunde", amount: "60" });
    const transferId = newId();
    await t.owner`insert into transfers (id, user_id, serial, kind, recipient_user_id, to_address, amount_usd, buffer_usd, note, state, state_version, created_at, updated_at, quote_id)
      values (${transferId}, ${BOB}, 'STL-2P8V-7731', 'send', ${ADA}, 'to', 60000000, 0, 'Second shooter', 'completed', 1, ${NOW}, ${NOW}, ${await transferQuote()})`;
    await t.owner`update receipts set transfer_id = ${transferId} where deposit_id = ${depositId}`;
    await enqueue("received", depositId);
    await run();
    expect(await only()).toMatchObject({ title: "Tunde sent you $60.00", body: "@bob · Second shooter" });
  });

  it("skips a notice that is no longer true, or too old", async () => {
    const depositId = await receipt();
    await enqueue("paid", depositId);
    clock.advance(86_400_000);
    expect(await run()).toEqual(["stale"]);
    expect(await sender.sent()).toEqual([]);
  });

  it("a later send carries only the time it has left", async () => {
    await enqueue("paid", await receipt());
    clock.advance(3_600_000);
    await run();
    expect((await only()).ttlSeconds).toBe(82_800);
  });

  it("a request: only while open, and only if requests are on", async () => {
    const linkId = newId();
    await t.owner`insert into payment_links (id, user_id, slug, amount, note, status, requested_from, expires_at)
      values (${linkId}, ${BOB}, 'abcd9x4k', 25000000, 'Prints', 'open', ${ADA}, ${later(600)})`;
    await enqueue("request", linkId);
    await run();
    expect(await only()).toMatchObject({ title: "Tunde requested $25.00", body: "For Prints. Tap to review and pay.", url: "https://app.settle.test/requests", ttlSeconds: 600 });

    for (const [change, why] of [
      [() => setNotificationPrefs({ uow: t.uow, clock }, ADA, { requests: false }), "turned_off"],
      [() => t.owner`update payment_links set status = 'closed' where id = ${linkId}`, "moved_on"],
    ] as const) {
      await t.owner`delete from outbox`;
      await enqueue("request", linkId);
      await change();
      expect(await run()).toEqual([why]);
    }
  });

  it("a request is announced to the person it was sent to and nobody else", async () => {
    const linkId = newId();
    await t.owner`insert into payment_links (id, user_id, slug, amount, status, requested_from) values (${linkId}, ${ADA}, 'mineabcd', 25000000, 'open', ${BOB})`;
    await enqueue("request", linkId);
    expect(await run()).toEqual(["not_found"]);
  });

  it("a revoked or expired session gets no push", async () => {
    await enqueue("paid", await receipt());
    await t.owner`update sessions set revoked_at = ${NOW} where id = ${adaSession}`;
    await run();
    expect(await sender.sent()).toEqual([]);
  });

  it("a device that signs out between the fan-out and its send gets nothing", async () => {
    await enqueue("paid", await receipt());
    const [first] = await queued();
    await deliverPush(deps(), nn(first).payload);
    await t.owner`update sessions set revoked_at = ${NOW} where id = ${adaSession}`;
    const [, device] = await queued();
    expect(await deliverPush(deps(), nn(device).payload)).toEqual({ do: "done", skipped: "no_device" });
    expect(await sender.sent()).toEqual([]);
  });

  const answering = (by: (endpoint: string) => Outcome<void>) => {
    const calls: string[] = [];
    const push: PushSender = {
      send: async (s) => {
        calls.push(s.endpoint);
        return by(s.endpoint);
      },
    };
    return { calls, push };
  };

  it("PUSH_GONE deletes that subscription and the job completes", async () => {
    await subscribe(ADA, await session(ADA), "two");
    await enqueue("paid", await receipt());
    const { push } = answering((e) => (e === endpoint("one") ? rejected("PUSH_GONE", "gone") : ok(undefined)));
    expect((await run(push)).sort()).toEqual(["done", "done", "gone"]);
    expect((await t.owner<{ endpoint: string }[]>`select endpoint from push_subscriptions`).map((r) => r.endpoint)).toEqual([endpoint("two")]);
  });

  it("an unknown outcome on one device retries only the devices not yet sent", async () => {
    await subscribe(ADA, await session(ADA), "two");
    await enqueue("paid", await receipt());
    const { calls, push } = answering((e) => (e === endpoint("two") ? unknownOutcome("timeout") : ok(undefined)));
    expect((await run(push)).sort()).toEqual(["done", "done", "retry"]);
    expect(calls.sort()).toEqual([endpoint("one"), endpoint("two")]);
    // One job per device, under keys of their own: a retry is of that job alone.
    expect((await queued()).map((m) => m.key.split(":").length)).toEqual([2, 3, 3]);
  });

  it("any other refusal is final, and keeps the subscription", async () => {
    await enqueue("paid", await receipt());
    const { push } = answering(() => rejected("NOTIFY_REJECTED", "no"));
    expect(await run(push)).toEqual(["done", "rejected"]);
    expect(await t.owner`select * from push_subscriptions`).toHaveLength(1);
  });

  it("checks the address again before sending, and drops one that is not a push service", async () => {
    await enqueue("paid", await receipt());
    await t.owner`update push_subscriptions set endpoint = 'https://10.0.0.1/x'`;
    expect(await run()).toEqual(["done", "bad_endpoint"]);
    expect(await sender.sent()).toEqual([]);
    expect(await t.owner`select * from push_subscriptions`).toHaveLength(0);
  });

  it("with no sender configured, the job just completes", async () => {
    await enqueue("paid", await receipt());
    expect(await run(null)).toEqual(["not_configured"]);
  });

  it("a new sign-in's push is never sent to the device it is about, goes even if it signed out, and stops once that device is forgotten", async () => {
    const theirs = "a".repeat(64);
    await t.owner`insert into user_devices (user_id, device_sha256, first_seen_at) values (${ADA}, ${theirs}, ${NOW})`;
    const second = await session(ADA);
    await t.owner`update sessions set device_sha256 = ${theirs} where id in (${adaSession}, ${second})`;
    await subscribe(ADA, adaSession, "ada");
    await subscribe(ADA, second, "second");
    await subscribe(ADA, await session(ADA), "other");
    await enqueue("new_device", adaSession);
    expect(await run()).toEqual(["done", "done"]);
    expect(await only()).toMatchObject({ endpoint: endpoint("other"), title: "New sign-in on a new device", url: "https://app.settle.test/settings" });
    // Signed straight out again: the person still hears of it.
    await t.owner`delete from outbox`;
    await t.owner`update sessions set revoked_at = ${NOW} where id = ${adaSession}`;
    await enqueue("new_device", adaSession);
    expect(await run()).toEqual(["done", "done"]);
    // Once its owner has pressed, there is nothing left to say.
    await t.owner`delete from outbox`;
    await t.owner`update user_devices set forgotten_at = ${NOW}`;
    await enqueue("new_device", adaSession);
    expect(await run()).toEqual(["moved_on"]);
    // Someone else's session is nothing of Ada's.
    await t.owner`delete from outbox`;
    await enqueue("new_device", bobSession);
    expect(await run()).toEqual(["not_found"]);
  });
});

async function transferQuote(): Promise<string> {
  const id = newId();
  await t.owner`insert into transfer_quotes (id, user_id, kind, recipient_user_id, to_address, amount_usd, buffer_usd, estimate_usd, expires_at, created_at, risk_version, limits_version, flags_version)
    values (${id}, ${BOB}, 'send', ${ADA}, 'to', 60000000, 0, 0, ${later(60)}, ${NOW}, 1, 1, 1)`;
  return id;
}

describe("limit_near", () => {
  const day = "2026-12-22";
  const near = (usedAfter: string, daily = "200") => t.uow.run((r) => notePushLimitNear(r, { userId: ADA, usedAfter: parseUsd(usedAfter), daily: parseUsd(daily), now: clock.now() }));

  beforeEach(async () => {
    await subscribe(ADA, adaSession, "one");
    const limits = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "5000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "20000.00" } } };
    const flags = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: true, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true };
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason) values
      ('limit_tiers', 1, ${t.owner.json(limits)}, '1970-01-01', 'seed', 'test'), ('feature_flags', 1, ${t.owner.json(flags)}, '1970-01-01', 'seed', 'test')`;
  });

  it("queues once a Lagos day, from 90% of the daily limit", async () => {
    await near("179.99");
    expect(await queued()).toEqual([]);
    await near("180");
    await near("190");
    expect((await queued()).map((m) => m.key)).toEqual([`limit_near:${ADA}:${day}`]);
    clock.advance(13 * 3_600_000);
    await near("180");
    expect((await queued()).map((m) => m.key)).toEqual([`limit_near:${ADA}:${day}`, `limit_near:${ADA}:2026-12-23`]);
  });

  it("not at or past the limit: that is the limit email's to say", async () => {
    await near("200");
    await near("240");
    expect(await queued()).toEqual([]);
  });

  it("not with Limits off", async () => {
    await setNotificationPrefs({ uow: t.uow, clock }, ADA, { limits: false });
    await near("200");
    expect(await queued()).toEqual([]);
  });

  async function movedOut(amount: string): Promise<void> {
    const id = newId();
    await t.owner`insert into transfers (id, user_id, serial, kind, recipient_user_id, to_address, amount_usd, buffer_usd, state, state_version, created_at, updated_at, quote_id)
      values (${id}, ${ADA}, ${id.slice(-12)}, 'send', ${BOB}, 'to', ${parseUsd(amount).toString()}, 0, 'completed', 1, ${NOW}, ${NOW}, ${await transferQuote()})`;
  }

  it("says what is left when it is sent, and what would raise it", async () => {
    await near("180");
    await movedOut("180");
    await run();
    const m = await only();
    expect(m).toMatchObject({ title: "$20 left of today's $200", body: "Verify your NIN and BVN to raise it to $2,000 a day.", url: "https://app.settle.test/settings/verify" });
    // Not held past Lagos midnight: 13 hours from 11:00.
    expect(m.ttlSeconds).toBe(13 * 3600);
  });

  it("skips it when the day has reached the limit by the time it is sent", async () => {
    await near("180");
    await movedOut("200");
    expect(await run()).toEqual(["moved_on"]);
    expect(await sender.sent()).toEqual([]);
  });

  it("skips it when the money came back, the day ended or Limits went off", async () => {
    await near("180");
    expect(await run()).toEqual(["moved_on"]);
    await t.owner`delete from outbox`;
    await near("180");
    await movedOut("190");
    await setNotificationPrefs({ uow: t.uow, clock }, ADA, { limits: false });
    expect(await run()).toEqual(["turned_off"]);
    await setNotificationPrefs({ uow: t.uow, clock }, ADA, { limits: true });
    await t.owner`delete from outbox`;
    await near("190");
    clock.advance(13 * 3_600_000);
    expect(await run()).toEqual(["moved_on"]);
  });
});
