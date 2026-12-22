import { newId } from "@settle/contracts";
import { createFakePush, FixedClock } from "@settle/fakes";
import { createDb, createUnitOfWork, type Db } from "@settle/persistence";
import { testCipher, useTestDb } from "@settle/persistence/testing";
import type { Logger, UnitOfWork } from "@settle/ports";
import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { settleCheck } from "../compliance/documentPoll.js";
import { issueSession } from "../identity/issue.js";
import { deliverPush, savePushSubscription } from "../notify/push.js";
import { parsePushPayload } from "../notify/pushQueue.js";
import { completeRecovery } from "./complete.js";
import { confirmContacts, releaseRecovery, unfreezeUser } from "./unfreeze.js";
import { unfrozenNotice } from "./unfrozen.js";

const t = useTestDb();
const NOW = new Date("2026-12-08T10:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const BOB = "0192f0a0-0000-7000-8000-0000000000b2";
const SECRET = "not-me-token-secret-0123456789abcdef";
const ACTOR = { actor: "ops-cli:tester" };
const NEW_EMAIL = { kind: "email" as const, value: "ada.new@example.com" };
const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => quiet };
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: true, tier2Enabled: true, tier3Enabled: true, recoveryEnabled: true, tier2RequiresBvn: true };

let ownerDb: Db | undefined;
/** Ops' connection: the only one that unfreezes and releases. Everything else runs as the app, like the worker. */
let owner: UnitOfWork;
let clock: FixedClock;

beforeEach(async () => {
  clock = new FixedClock(NOW);
  ownerDb ??= createDb(t.ownerUrl, { max: 2 });
  owner = createUnitOfWork(ownerDb, { cipher: testCipher(), log: quiet });
  await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada', 'ready', 2), (${BOB}, 'bob', 'Bob', 'ready', 1)`;
  await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA})`;
  for (const [kind, value] of [["limit_tiers", LIMITS], ["feature_flags", FLAGS], ["risk_settings", RISK]] as const) {
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values (${kind}, 1, ${t.owner.json(value as never)}, '1970-01-01', 'seed', 'test')`;
  }
});
afterAll(async () => {
  await ownerDb?.$client.end();
});

const at = (ms: number) => new Date(NOW.getTime() + ms);
const freeze = () => t.owner`update users set frozen_at = ${clock.now().toISOString()} where id = ${ADA}`;
const lockUntil = (until: Date) => t.uow.run((r) => r.accounts.extendMoneyOutLock(ADA, until));
const unfreeze = (release: string[] = []) => unfreezeUser({ uow: owner, clock }, { userId: ADA, actor: ACTOR, note: "called the owner", release });
const complete = (id: string) => completeRecovery({ uow: t.uow, clock, log: quiet, notMeTokenSecret: SECRET }, id);

type Row = { id: string; topic: string; payload: Record<string, unknown>; available_at: Date };
const queued = async () =>
  (await t.owner<Row[]>`select id, topic, payload, available_at from outbox where status = 'pending' and (payload ->> 'template' = 'account_unfrozen' or payload ->> 'event' = 'unfrozen') order by topic, id`).map((x) => ({ ...x }));
/** When it is due. A push for now has the database's time, which is not the test clock's: `at` says the same. */
const dueAt = (x: Row): Date => (x.topic === "notify.push" ? new Date(Math.min(x.available_at.getTime(), Date.parse(String(x.payload["at"])))) : x.available_at);
const times = async () => (await queued()).map((x) => [x.topic, dueAt(x).toISOString()]);
const both = (when: Date) => [["notify.push", when.toISOString()], ["notify.security", when.toISOString()]];

const push = createFakePush();
/** Runs everything due now as the worker would; answers the notices the person got: each contact, or "push". */
async function deliver(): Promise<string[]> {
  const got: string[] = [];
  for (;;) {
    const row = (await queued()).find((x) => dueAt(x).getTime() <= clock.now().getTime());
    if (!row) return got.sort();
    let next: Date | null = null;
    if (row.topic === "notify.security") {
      const n = await unfrozenNotice({ uow: t.uow, clock }, ADA, new Date(String(row.payload["unfrozenAt"])));
      if (n.kind === "send") got.push(...n.recipients.filter((c) => (c.kind === "email") === (n.channel === "email")).map((c) => c.value));
      if (n.kind === "wait") next = n.until;
    } else {
      const payload = parsePushPayload(row.payload);
      if (!payload) throw new Error("bad push");
      const before = (await push.sent()).length;
      await deliverPush({ uow: t.uow, clock, push, webOrigin: "https://app.settle.test", siteOrigin: "https://settle.test" }, payload);
      if ((await push.sent()).length > before) got.push("push");
    }
    if (next) await t.owner`update outbox set available_at = ${next.toISOString()} where id = ${row.id}`;
    else await t.owner`update outbox set status = 'done' where id = ${row.id}`;
  }
}

/** A recovery of Ada held at awaiting_review with identity proved, or waiting on a document check. */
async function held(o: { checkId?: string; contact?: { kind: "email" | "phone"; value: string }; createdAt?: Date } = {}): Promise<string> {
  const id = newId();
  const createdAt = o.createdAt ?? clock.now();
  await t.uow.run(async (r) => {
    if (o.checkId) await r.compliance.insertCheck({ id: o.checkId, userId: ADA, purpose: "recovery", kind: "document", number: null, providerRef: `doc_${o.checkId}`, status: "pending", createdAt, decidedAt: null, pairCheckId: null, confirmVerdict: null });
    await r.recovery.insertAttempt({ id, tokenSha256: id.replace(/-/g, "").padEnd(64, "0"), expiresAt: new Date(createdAt.getTime() + 1_800_000), createdAt });
    await r.recovery.advanceAttempt(id, "bank", { userId: ADA, step: "awaiting_review", newContact: o.contact ?? NEW_EMAIL, ...(o.checkId ? { documentCheckId: o.checkId } : { identityPassedAt: createdAt }) });
  });
  return id;
}
/** Ada's browser, signed in with push on. */
async function device(name = "ada"): Promise<void> {
  const before = new Set((await t.owner<{ id: string }[]>`select id from sessions`).map((s) => s.id));
  await t.uow.run((r) => issueSession(r, { bytes: (n) => new Uint8Array(randomBytes(n)), digits: () => "0" }, { userId: ADA, userAgent: "test", now: clock.now() }));
  const s = (await t.owner<{ id: string }[]>`select id from sessions`).find((x) => !before.has(x.id));
  await savePushSubscription({ uow: t.uow, clock }, ADA, s?.id ?? "", { endpoint: `https://fcm.googleapis.com/fcm/send/${name}-${newId()}`, p256dh: `B${"a".repeat(86)}`, auth: "a".repeat(22) });
}

describe("money can leave again: told once for each unfreeze, only when it is true", () => {
  it("an unfreeze with nothing else holding money tells the person now", async () => {
    await device();
    await freeze();
    await unfreeze();
    expect(await times()).toEqual(both(NOW));
    expect(await deliver()).toEqual(["ada@example.com", "push"]);
  });

  it("goes by SMS to someone with no email address when it is sent", async () => {
    await freeze();
    await unfreeze();
    await t.owner`update contacts set kind = 'phone', value = '+2348011112222' where user_id = ${ADA}`;
    expect(await deliver()).toEqual(["+2348011112222"]);
  });

  it.each([
    ["unfreezeUser", () => unfreeze()],
    ["confirmContacts", () => confirmContacts({ uow: owner, clock }, { userId: ADA, keep: "current", actor: ACTOR, note: "called the owner" })],
  ])("%s while a recovery's lock is running waits for the lock's end", async (_name, act) => {
    await lockUntil(at(DAY));
    await freeze();
    await act();
    expect(await times()).toEqual(both(at(DAY)));
    // Neither is claimed before then.
    expect((await queued()).map((x) => x.available_at)).toEqual([at(DAY), at(DAY)]);
    clock.advance(DAY - 1);
    expect(await deliver()).toEqual([]);
    clock.advance(1);
    await device();
    // The push is news from the lock's end, not a day old.
    expect(await deliver()).toEqual(["ada@example.com", "push"]);
    clock.advance(3 * DAY);
    expect(await deliver()).toEqual([]);
  });

  it("a hold extended while it waits moves it to the new end, and it is still sent once", async () => {
    await device();
    await lockUntil(at(DAY));
    await freeze();
    await unfreeze();
    await lockUntil(at(3 * DAY));
    clock.advance(DAY);
    expect(await deliver()).toEqual([]);
    expect(await times()).toEqual(both(at(3 * DAY)));
    clock.advance(2 * DAY);
    expect(await deliver()).toEqual(["ada@example.com", "push"]);
    expect(await queued()).toEqual([]);
  });

  it("frozen again while it waits: nothing is sent, and the next unfreeze has a notice of its own", async () => {
    await device();
    await lockUntil(at(DAY));
    await freeze();
    await unfreeze();
    clock.advance(HOUR);
    await freeze();
    clock.advance(DAY);
    expect(await deliver()).toEqual([]);
    expect(await queued()).toEqual([]);
    await unfreeze();
    expect(await deliver()).toEqual(["ada@example.com", "push"]);
  });

  it("frozen and unfrozen again before the lock ends: one true message, not two", async () => {
    await device();
    await lockUntil(at(DAY));
    await freeze();
    await unfreeze();
    clock.advance(HOUR);
    await freeze();
    await unfreeze();
    clock.advance(DAY - HOUR);
    expect(await deliver()).toEqual(["ada@example.com", "push"]);
    expect(await queued()).toEqual([]);
  });

  it("unfrozen twice, each after its notice went: one for each", async () => {
    for (let i = 0; i < 2; i++) {
      await freeze();
      await unfreeze();
      expect(await deliver()).toEqual(["ada@example.com"]);
      clock.advance(HOUR);
    }
  });

  it("a lock with no valid end is looked at again, never promised away or dropped", async () => {
    await freeze();
    await t.owner`update users set money_out_locked_until = 'infinity' where id = ${ADA}`;
    await unfreeze();
    clock.advance(DAY);
    expect(await deliver()).toEqual([]);
    expect(await queued()).toHaveLength(2);
  });
});

describe("a recovery released by the unfreeze", () => {
  it("says nothing at the unfreeze; its completion queues the notice for the end of its hold, to the contacts of then", async () => {
    await device();
    const id = await held();
    await freeze();
    clock.advance(1000);
    expect(await unfreeze([id])).toMatchObject({ kind: "done", released: 1 });
    expect(await queued()).toEqual([]);
    clock.advance(HOUR);
    expect(await complete(id)).toMatchObject({ kind: "ok", value: { step: "done" } });
    const end = at(1000 + HOUR + DAY);
    expect(await times()).toEqual(both(end));
    await complete(id);
    expect(await queued()).toHaveLength(2);
    // Everyone was signed out by the recovery: the device is the one signed in since.
    await device("new");
    clock.advance(DAY);
    expect(await deliver()).toEqual([NEW_EMAIL.value, "push"]);
  });

  it("a longer lock already there is the one it waits for", async () => {
    const id = await held();
    await lockUntil(at(5 * DAY));
    await freeze();
    await unfreeze([id]);
    await complete(id);
    expect(await times()).toEqual(both(at(5 * DAY)));
  });

  it("released before, then frozen, then kept by the unfreeze: the same", async () => {
    // Held after "It wasn't me" pressed on an older change, so ops could release it.
    await t.uow.run(async (r) => {
      const changeId = newId();
      await r.recovery.insertContactChange({ id: changeId, userId: ADA, attemptId: newId(), oldContacts: [], newContact: NEW_EMAIL, notMeTokenSha256: "a".repeat(64), notMeExpiresAt: at(-DAY), holdUntil: at(-4 * DAY), createdAt: at(-5 * DAY) });
      await r.recovery.markUndone(changeId, at(-4 * DAY));
    });
    const id = await held();
    expect(await releaseRecovery({ uow: owner, clock }, { attemptId: id, actor: ACTOR, note: "called the owner" })).toBeNull();
    clock.advance(HOUR);
    await freeze();
    await unfreeze([id]);
    expect(await queued()).toEqual([]);
    await complete(id);
    expect(await times()).toEqual(both(at(HOUR + DAY)));
  });

  it("two released: one notice, after the second one's hold", async () => {
    const first = await held();
    const second = await held({ contact: { kind: "phone", value: "+2348055555555" } });
    await freeze();
    await unfreeze([first, second]);
    await complete(first);
    expect(await queued()).toEqual([]);
    clock.advance(DAY);
    expect(await complete(second)).toMatchObject({ value: { step: "done" } });
    expect(await times()).toEqual(both(at(2 * DAY)));
    clock.advance(DAY);
    expect(await deliver()).toEqual([NEW_EMAIL.value]);
  });

  it("frozen again before it completes, and unfrozen without it: one notice, from the second unfreeze", async () => {
    const id = await held();
    await freeze();
    await unfreeze([id]);
    clock.advance(HOUR);
    await freeze();
    expect(await complete(id)).toMatchObject({ value: { step: "awaiting_review" } });
    expect(await queued()).toEqual([]);
    await unfreeze();
    expect(await deliver()).toEqual(["ada@example.com"]);
    expect(await queued()).toEqual([]);
  });

  // Nothing holds the money of an account whose released recovery came to nothing: the promise is kept then.
  it("refused by its document check: told then, once", async () => {
    const checkId = newId();
    const id = await held({ checkId });
    await freeze();
    await unfreeze([id]);
    expect(await queued()).toEqual([]);
    clock.advance(HOUR);
    expect(await settleCheck({ uow: t.uow, clock, log: quiet }, checkId, "reject", { actor: "ops:x", note: "not them" })).toMatchObject({ kind: "ok" });
    expect(await deliver()).toEqual(["ada@example.com"]);
  });

  it("too old to complete: told then, once", async () => {
    const id = await held();
    await freeze();
    await unfreeze([id]);
    clock.advance(7 * DAY + 1);
    expect(await complete(id)).toMatchObject({ value: { step: "dead" } });
    expect(await deliver()).toEqual(["ada@example.com"]);
  });

  it("its contact taken by someone else: told then, and not again when it is finished with another", async () => {
    const id = await held();
    await freeze();
    await unfreeze([id]);
    await t.owner`insert into contacts (kind, value, user_id) values ('email', ${NEW_EMAIL.value}, ${BOB})`;
    expect(await complete(id)).toMatchObject({ kind: "rejected", code: "CONTACT_IN_USE" });
    expect(await deliver()).toEqual(["ada@example.com"]);
    await t.uow.run((r) => r.recovery.advanceAttempt(id, "contact", { step: "awaiting_review", newContact: { kind: "phone", value: "+2348055555555" } }));
    expect(await complete(id)).toMatchObject({ value: { step: "done" } });
    clock.advance(2 * DAY);
    expect(await deliver()).toEqual([]);
  });
});

describe("a recovery no unfreeze released", () => {
  it("completes with no such notice: never frozen, or released after the unfreeze that was told", async () => {
    const id = await held();
    await complete(id);
    expect(await queued()).toEqual([]);

    clock.advance(2 * DAY);
    await freeze();
    await unfreeze();
    expect(await deliver()).toEqual([NEW_EMAIL.value]);
    clock.advance(HOUR);
    const later = await held({ contact: { kind: "phone", value: "+2348055555555" } });
    await owner.run((r) => r.recovery.releaseAttempt(later, clock.now()));
    clock.advance(HOUR);
    expect(await complete(later)).toMatchObject({ value: { step: "done" } });
    expect(await queued()).toEqual([]);
  });
});
