import { usd, ok, rejected, unknown } from "@settle/contracts";
import type { Notifier } from "@settle/ports";
import { afterEach, describe, expect, it } from "vitest";
import { runChainPollOnce } from "./loops/chainPoll.js";
import { runOutboxOnce } from "./loops/outbox.js";
import { enqueue, EMAIL, outboxRows, seedUser, testEnv, useWorker, walletAddress } from "./testing/harness.js";
import { composeWorker } from "./compose.js";
import { createFakeSanctionsSource, FixedClock } from "@settle/fakes";
import { seedConfig } from "./testing/payouts.js";
import { createHeartbeat, createWorker } from "./worker.js";

const h = useWorker();

const hintPayload = (txHash: string) => ({ chain: "base", txHash, firstSeenAt: new Date().toISOString() });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => Promise<boolean>, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(20);
  }
};

/** Provisions the user's wallet through the outbox and returns the deposit address. */
async function provisioned(): Promise<{ userId: string; address: string }> {
  const userId = await seedUser(h);
  expect(await runOutboxOnce(h.deps())).toBe(1);
  // Provisioning also enqueues address.watch (covered in handlers/addressWatch.test.ts); keep these tests' counts about their own topic.
  await h.t.owner`delete from outbox where topic = 'address.watch'`;
  return { userId, address: await walletAddress(h, userId) };
}

async function balanceOf(userId: string): Promise<bigint> {
  // The account is created by the first credit; before that there is nothing to read.
  return h.deps().uow.run((r) => r.ledger.balance(`user:${userId}:available`)).catch(() => 0n);
}

describe("outbox routing", () => {
  it("routes each topic to its handler", async () => {
    const { userId, address } = await provisioned();
    const [wp] = await outboxRows(h, "wallet.provision");
    expect(wp).toMatchObject({ status: "done" });
    const [u] = await h.t.owner<{ wallet_status: string }[]>`select wallet_status from users where id = ${userId}`;
    expect(u?.wallet_status).toBe("ready");

    const tx = await h.chain.emit({ to: address, amount: usd(10_000_000n) });
    await h.chain.confirm(tx.txHash, 12);
    await enqueue(h, "deposit.hint", `hook:base:${tx.txHash}`, hintPayload(tx.txHash));
    expect(await runOutboxOnce(h.deps())).toBe(1);
    expect(await balanceOf(userId)).toBe(10_000_000n);

    // The credit queued a notification; the next pass delivers it to the user's contact.
    expect(await runOutboxOnce(h.deps())).toBe(1);
    const sent = await h.notifier.sent();
    expect(sent.at(-1)).toMatchObject({ channel: "email", to: EMAIL, template: "payment_received", data: { amount: "$10.00" } });
    // An anonymous payment leaves the payer out: the template says "Someone".
    expect(sent.at(-1)?.data).not.toHaveProperty("payer");
    expect((await outboxRows(h)).map((r) => r.status)).toEqual(["done", "done", "done"]);
  });

  it("a phone-only user is not texted about money received, and the message is not dead-lettered", async () => {
    const userId = await seedUser(h, { contact: { kind: "phone", value: "+2348012345678" } });
    await enqueue(h, "notify.payment_received", "deposit:x", { userId, depositId: "x", serial: "STL-0000-0000", amount: "5000000", payerName: "Chidi" });
    await runOutboxOnce(h.deps());
    await runOutboxOnce(h.deps());
    expect((await h.notifier.sent()).filter((m) => m.to === "+2348012345678")).toEqual([]);
    expect((await outboxRows(h, "notify.payment_received")).map((r) => r.status)).toEqual(["done"]);
  });

  it("unknown topic is dead-lettered, not dropped", async () => {
    await enqueue(h, "mystery.topic", "k1", { a: 1 });
    expect(await runOutboxOnce(h.deps())).toBe(1);
    const [row] = await outboxRows(h);
    expect(row).toMatchObject({ topic: "mystery.topic", status: "dead", attempts: 1 });
    expect(row?.last_error).toContain("unknown topic");
  });

  it("a malformed payload is dead-lettered at once", async () => {
    await enqueue(h, "deposit.hint", "bad", { nope: true });
    await runOutboxOnce(h.deps());
    expect((await outboxRows(h))[0]).toMatchObject({ status: "dead", attempts: 1 });
  });

  it("pending deposit is deferred, not counted as an attempt, and retried after the delay", async () => {
    const { userId, address } = await provisioned();
    const tx = await h.chain.emit({ to: address, amount: usd(3_000_000n) }); // 1 confirmation
    await enqueue(h, "deposit.hint", `hook:base:${tx.txHash}`, hintPayload(tx.txHash));
    await runOutboxOnce(h.deps());
    const [row] = await outboxRows(h, "deposit.hint");
    expect(row).toMatchObject({ status: "pending", attempts: 0 });
    expect(row?.in_future_s).toBeGreaterThan(20);
    expect(await balanceOf(userId)).toBe(0n);

    // Not due yet: nothing is claimed.
    expect(await runOutboxOnce(h.deps())).toBe(0);

    await h.chain.confirm(tx.txHash, 12);
    await h.t.owner`update outbox set available_at = now() where topic = 'deposit.hint'`;
    expect(await runOutboxOnce(h.deps())).toBe(1);
    expect((await outboxRows(h, "deposit.hint"))[0]).toMatchObject({ status: "done", attempts: 0 });
    expect(await balanceOf(userId)).toBe(3_000_000n);
  });

  it("a handleDepositHint that throws is failed with backoff, never completed", async () => {
    const boom = { ...h.chain, transfersInTx: () => Promise.reject(new Error("db down")) } as never;
    await enqueue(h, "deposit.hint", "hook:base:0x1", hintPayload(`0x${"1".repeat(64)}`));
    await runOutboxOnce(h.deps({ observer: boom }));
    const [row] = await outboxRows(h);
    expect(row).toMatchObject({ status: "pending", attempts: 1 });
    expect(row?.last_error).toBe("handler threw Error"); // the class name only, never the message
    expect(row?.in_future_s).toBeGreaterThan(0.5); // 2^1 s backoff
  });

  it("a handler over the timeout is failed", async () => {
    const hang = { ...h.chain, transfersInTx: () => new Promise(() => {}) } as never;
    await enqueue(h, "deposit.hint", "hook:base:0x2", hintPayload(`0x${"2".repeat(64)}`));
    const started = Date.now();
    await runOutboxOnce(h.deps({ observer: hang, handlerTimeoutMs: 100 }));
    expect(Date.now() - started).toBeLessThan(3000);
    const [row] = await outboxRows(h);
    expect(row).toMatchObject({ status: "pending", attempts: 1 });
    expect(row?.last_error).toBe("handler threw HandlerTimeout");
  });

  it("deposit.hint dead-letters only after 20 attempts", async () => {
    const boom = { ...h.chain, transfersInTx: () => Promise.reject(new Error("x")) } as never;
    await enqueue(h, "deposit.hint", "hook:base:0x3", hintPayload(`0x${"3".repeat(64)}`));
    await h.t.owner`update outbox set attempts = 18`;
    await runOutboxOnce(h.deps({ observer: boom }));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "pending", attempts: 19 });
    await h.t.owner`update outbox set available_at = now()`;
    await runOutboxOnce(h.deps({ observer: boom }));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "dead", attempts: 20 });
  });
});

describe("wallet.provision outcomes", () => {
  const w = () => h.deps().wallet;
  it("retry fails with backoff (max 10); needs_review completes", async () => {
    const retry = { ...w(), manifest: { ...w().manifest, createAccountRetrySafe: true }, createAccount: async () => unknown<never>("t") } as never;
    await seedUser(h);
    await runOutboxOnce(h.deps({ wallet: retry }));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "pending", attempts: 1 });
    await h.t.owner`update outbox set attempts = 9, available_at = now()`;
    await runOutboxOnce(h.deps({ wallet: retry }));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "dead", attempts: 10 });
  });

  it("a wallet.provision dead-lettered at max attempts flags the user needs_review (never stuck at pending)", async () => {
    const retry = { ...w(), manifest: { ...w().manifest, createAccountRetrySafe: true }, createAccount: async () => unknown<never>("t") } as never;
    const userId = await seedUser(h);
    const walletStatus = async () => (await h.t.owner<{ wallet_status: string }[]>`select wallet_status from users where id = ${userId}`)[0]?.wallet_status;
    await runOutboxOnce(h.deps({ wallet: retry }));
    expect(await walletStatus()).toBe("pending"); // attempts left: still retrying
    await h.t.owner`update outbox set attempts = 9, available_at = now()`;
    await runOutboxOnce(h.deps({ wallet: retry }));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "dead", attempts: 10 });
    expect(await walletStatus()).toBe("needs_review");
    expect(h.logs.some((l) => l.event === "outbox.dead_letter" && l["topic"] === "wallet.provision")).toBe(true);
  });

  it.each([
    ["throws", (): Promise<never> => Promise.reject(new Error("boom"))],
    ["times out", (): Promise<never> => new Promise(() => {})],
  ])("a wallet.provision that %s on its last attempt also flags needs_review", async (_, createAccount) => {
    const userId = await seedUser(h);
    await h.t.owner`update outbox set attempts = 9`;
    await runOutboxOnce(h.deps({ wallet: { ...w(), createAccount } as never, handlerTimeoutMs: 100 }));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "dead", attempts: 10 });
    const [u] = await h.t.owner<{ wallet_status: string }[]>`select wallet_status from users where id = ${userId}`;
    expect(u?.wallet_status).toBe("needs_review");
  });

  it("needs_review is stored and the message completes", async () => {
    const reject = { ...w(), createAccount: async () => rejected<never>("PROVIDER_UNAVAILABLE", "no") } as never;
    const userId = await seedUser(h);
    await runOutboxOnce(h.deps({ wallet: reject }));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "done", attempts: 0 });
    const [u] = await h.t.owner<{ wallet_status: string }[]>`select wallet_status from users where id = ${userId}`;
    expect(u?.wallet_status).toBe("needs_review");
  });
});

describe("notify.payment_received outcomes", () => {
  const seedNotify = async () => {
    const userId = await seedUser(h);
    await h.t.owner`delete from outbox`;
    await enqueue(h, "notify.payment_received", "deposit:d1", { userId, depositId: "d1", serial: "STL-0000-0000", amount: "1000000", payerName: null });
  };
  const via = (send: Notifier["send"]) => h.deps({ notifier: { send } });

  it("a refused message completes (a retry would spam) and is logged without the contact", async () => {
    await seedNotify();
    await runOutboxOnce(via(async () => rejected("NOTIFY_REJECTED", "bounced")));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "done", attempts: 0 });
    expect(h.logs.some((l) => l.event === "outbox.notify_rejected")).toBe(true);
  });

  it("unknown fails with backoff (max 5)", async () => {
    await seedNotify();
    await runOutboxOnce(via(async () => unknown("timeout")));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "pending", attempts: 1 });
    await h.t.owner`update outbox set attempts = 4, available_at = now()`;
    await runOutboxOnce(via(async () => unknown("timeout")));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "dead", attempts: 5 });
  });

  it("a thrown error fails, and neither the stored error nor any log carries the contact", async () => {
    await seedNotify();
    await runOutboxOnce(via(async () => { throw new Error(`smtp refused ${EMAIL}`); }));
    const [row] = await outboxRows(h);
    expect(row).toMatchObject({ status: "pending", attempts: 1 });
    expect(row?.last_error).not.toContain(EMAIL);
    expect(JSON.stringify(h.logs)).not.toContain(EMAIL);
  });

  it("a user with no contact is dead-lettered (visible), without sending", async () => {
    const userId = await seedUser(h, { contact: null });
    await h.t.owner`delete from outbox`;
    await enqueue(h, "notify.payment_received", "deposit:d2", { userId, depositId: "d2", serial: "S", amount: "1000000", payerName: null });
    const before = (await h.notifier.sent()).length; // the fake store is not truncated between tests
    await runOutboxOnce(h.deps());
    expect((await outboxRows(h))[0]).toMatchObject({ status: "dead", attempts: 1 });
    expect(await h.notifier.sent()).toHaveLength(before);
  });
});

describe("one message is never handled twice at once", () => {
  const notify = async (key: string) => {
    const userId = await seedUser(h);
    await h.t.owner`delete from outbox where topic = 'wallet.provision'`;
    await enqueue(h, "notify.payment_received", key, { userId, depositId: key, serial: "S", amount: "1000000", payerName: null });
  };

  it("a message whose batch lease is nearly spent is deferred, not run", async () => {
    await notify("deposit:a");
    await notify("deposit:b");
    let calls = 0;
    const slow: Notifier["send"] = async () => {
      calls++;
      await sleep(300);
      return ok(undefined);
    };
    // lease 1000 ms, handler budget 900 ms: a message may only start in the first 100 ms of its lease.
    const handled = await runOutboxOnce(h.deps({ notifier: { send: slow }, leaseMs: 1000, handlerTimeoutMs: 900 }));
    expect(calls).toBe(1);
    expect(handled).toBe(1);
    const rows = await outboxRows(h);
    expect(rows.map((r) => r.status)).toEqual(["done", "pending"]);
    expect(rows[1]).toMatchObject({ attempts: 0 });
    expect(rows[1]?.in_future_s).toBeGreaterThan(0.3);
  });

  it("a timed-out handler is not run again while its promise is still pending", async () => {
    await notify("deposit:c");
    let calls = 0;
    const hang: Notifier["send"] = () => {
      calls++;
      return new Promise(() => {});
    };
    const deps = h.deps({ notifier: { send: hang }, handlerTimeoutMs: 100 });
    await runOutboxOnce(deps);
    expect((await outboxRows(h))[0]).toMatchObject({ status: "pending", attempts: 1 });

    await h.t.owner`update outbox set available_at = now()`; // due again: re-claimed by the same worker
    expect(await runOutboxOnce(deps)).toBe(0);
    expect(calls).toBe(1);
    expect((await outboxRows(h))[0]).toMatchObject({ status: "pending", attempts: 1 }); // deferred, no attempt counted
    const row = (await outboxRows(h))[0];
    expect(h.logs.at(-1)).toMatchObject({ event: "outbox.deferred_in_flight", messageId: row?.id, kind: "notify.payment_received" });
  });
});

describe("chain poll", () => {
  it("a poll that never resolves times out, is logged, and does not block shutdown", async () => {
    // Deterministic: no wall-clock limit. The scan never settles, so stop() can only resolve through the
    // handler timeout; a stop that waited on the scan itself would never resolve (the test would time out).
    let entries = 0;
    let workerInScan: () => void = () => {};
    const inScan = new Promise<void>((r) => (workerInScan = r));
    const hang = { ...h.chain, transfersTo: () => (++entries === 2 && workerInScan(), new Promise(() => {})) } as never;
    const deps = h.deps({ observer: hang, handlerTimeoutMs: 100, outboxIntervalMs: 10, pollIntervalMs: 10 });
    expect(await runChainPollOnce(deps, "base")).toBe(false);
    expect(h.logs.at(-1)).toMatchObject({ event: "poll", chain: "base", outcome: "timeout" });

    const worker = createWorker(deps);
    await inScan; // the worker's own poll is now inside the hung scan
    await worker.stop();
    // The scan the worker was parked in ended through the timeout (more passes may have run under load).
    expect(h.logs.filter((l) => l.event === "poll" && l["outcome"] === "timeout").length).toBeGreaterThanOrEqual(2);
    expect(h.logs.filter((l) => l.event === "poll").at(-1)).toMatchObject({ outcome: "timeout" });
  });

  it("a poll error is logged and does not throw", async () => {
    const boom = { ...h.chain, transfersTo: () => Promise.reject(new Error("rpc down")) } as never;
    await expect(runChainPollOnce(h.deps({ observer: boom }), "base")).resolves.toBe(false);
    expect(h.logs.at(-1)).toMatchObject({ event: "poll", chain: "base", outcome: "error", errorName: "Error" });
  });

  it("poll + outbox credits a FakeChain transfer end to end", async () => {
    const { userId, address } = await provisioned();
    const tx = await h.chain.emit({ to: address, amount: usd(25_000_000n) });
    await h.chain.confirm(tx.txHash, 12);

    await runChainPollOnce(h.deps(), "base");
    expect((await outboxRows(h, "deposit.hint")).map((r) => r.key)).toEqual([`poll:base:${tx.txHash}:${tx.blockNumber}`]);
    expect(await runOutboxOnce(h.deps())).toBe(1);
    expect(await balanceOf(userId)).toBe(25_000_000n);

    // A rescan and a webhook for the same transaction credit nothing more.
    await h.t.owner`update outbox set status = 'done' where topic = 'notify.payment_received'`;
    await runChainPollOnce(h.deps(), "base");
    await enqueue(h, "deposit.hint", `hook:base:${tx.txHash}`, hintPayload(tx.txHash));
    await runOutboxOnce(h.deps());
    expect(await balanceOf(userId)).toBe(25_000_000n);
    const [n] = await h.t.owner<{ n: number }[]>`select count(*)::int as n from deposits`;
    expect(n?.n).toBe(1);
  });
});

describe("shutdown", () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  afterEach(() => {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  });

  it("finishes the in-flight message, then stops claiming", async () => {
    const userId = await seedUser(h);
    await h.t.owner`delete from outbox`;
    await enqueue(h, "notify.payment_received", "deposit:s1", { userId, depositId: "s1", serial: "S", amount: "1000000", payerName: null });

    let entered: () => void = () => {};
    const inHandler = new Promise<void>((r) => (entered = r));
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const slow: Notifier["send"] = async () => {
      entered();
      await gate;
      return ok(undefined);
    };
    // The loops' sleeps use the marker interval below. Those timers are captured instead of scheduled, so the test
    // (not the clock) decides when a sleeping loop wakes; every other timer is the real one.
    const MARK = 7_777;
    const sleeping = new Map<object, () => void>();
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms !== MARK) return realSetTimeout(fn, ms, ...(rest as []));
      const handle = {};
      sleeping.set(handle, fn);
      return handle as unknown as NodeJS.Timeout;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((t: unknown) => {
      if (sleeping.delete(t as object)) return;
      realClearTimeout(t as NodeJS.Timeout);
    }) as typeof clearTimeout;
    // Counts every claim the loops make: `claimBatch` runs through `db.execute`.
    const base = h.deps({ notifier: { send: slow }, outboxIntervalMs: MARK, pollIntervalMs: MARK });
    let dbCalls = 0;
    const db = new Proxy(base.db, {
      get(target, prop, recv) {
        const v = Reflect.get(target, prop, recv);
        if (prop !== "execute") return v;
        return (...args: unknown[]) => { dbCalls += 1; return (v as (...a: unknown[]) => unknown).apply(target, args); };
      },
    });
    const worker = createWorker({ ...base, db });
    await inHandler;

    let stopped = false;
    const stopping = worker.stop().then(() => { stopped = true; });
    // The handler is parked on the gate, so stop() cannot have resolved, however long this takes.
    expect((await outboxRows(h))[0]).toMatchObject({ status: "pending" });
    expect(stopped).toBe(false); // waits for the in-flight message

    release();
    await stopping;
    expect((await outboxRows(h))[0]).toMatchObject({ status: "done" });

    // stop() resolved, so no loop may claim again, however much (virtual) time passes.
    const callsAtStop = dbCalls;
    await enqueue(h, "notify.payment_received", "deposit:late", { userId, depositId: "late", serial: "L", amount: "1000000", payerName: null });
    // Wake every loop that is still sleeping, as its interval elapsing would, and let any claim it starts reach the db.
    for (const wake of [...sleeping.values()]) wake();
    await new Promise<void>((r) => setImmediate(r));
    expect(dbCalls).toBe(callsAtStop);
    expect((await outboxRows(h)).find((r) => r.key === "deposit:late")).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("releases the unprocessed rest of a claimed batch without counting an attempt", async () => {
    await enqueue(h, "mystery.topic", "a", {});
    await enqueue(h, "mystery.topic", "b", {});
    expect(await runOutboxOnce(h.deps(), () => true)).toBe(0);
    const rows = await outboxRows(h);
    expect(rows.map((r) => [r.status, r.attempts])).toEqual([["pending", 0], ["pending", 0]]);
  });
});

describe("composeWorker timing guard", () => {
  it("refuses a lease that is not longer than the handler timeout", async () => {
    const env = testEnv("postgres://unused:unused@localhost:1/unused");
    await expect(composeWorker(env, { leaseMs: 30_000, handlerTimeoutMs: 30_000 })).rejects.toThrow(/leaseMs.*handlerTimeoutMs/);
    await expect(composeWorker(env, { leaseMs: 1_000, handlerTimeoutMs: 5_000 })).rejects.toThrow(/leaseMs/);
  });

  it("the defaults are valid", async () => {
    const env = testEnv("postgres://unused:unused@localhost:1/unused");
    // Passes the guard, then fails at the unreachable database: not the timing error.
    const err = await composeWorker(env, {}).then(() => undefined, (e: unknown) => e);
    expect(String((err as Error | undefined)?.message ?? "")).not.toMatch(/leaseMs/);
  });
});

describe("heartbeats", () => {
  it("writes each loop's heartbeat row at most every 15 s; a failed write is retried on the next pass", async () => {
    const clock = new FixedClock(new Date("2026-06-01T00:00:00Z"));
    const at = async (name: string) => (await h.t.owner<{ at: Date }[]>`select at from worker_heartbeats where name = ${name}`)[0]?.at.toISOString();
    const beat = createHeartbeat({ uow: h.deps().uow, clock, log: h.deps().log });
    expect(await beat("outbox")).toBe(true);
    expect(await at("outbox")).toBe("2026-06-01T00:00:00.000Z");
    clock.advance(14_999);
    expect(await beat("outbox")).toBe(false); // throttled: no write
    expect(await at("outbox")).toBe("2026-06-01T00:00:00.000Z");
    expect(await beat("poll")).toBe(true); // per loop
    clock.advance(1);
    expect(await beat("outbox")).toBe(true);
    expect(await at("outbox")).toBe("2026-06-01T00:00:15.000Z");

    let fail = true;
    const flaky = { run: (f: never) => (fail ? Promise.reject(new Error("db down")) : h.deps().uow.run(f)) } as never;
    const beat2 = createHeartbeat({ uow: flaky, clock, log: h.deps().log });
    expect(await beat2("retention")).toBe(false);
    fail = false;
    expect(await beat2("retention")).toBe(true); // not throttled by the failed attempt
    expect(h.logs.some((l) => l.event === "heartbeat" && l["outcome"] === "error")).toBe(true);
  });

  it("poll counts only successful scans: scans that keep failing make poll stale (health and readyz row) while outbox stays fresh", async () => {
    const clock = new FixedClock(new Date("2026-06-01T00:00:00Z"));
    let scans = 0;
    let secondScan: () => void = () => {};
    const twoScans = new Promise<void>((r) => (secondScan = r));
    const boom = { ...h.chain, transfersTo: () => (++scans === 2 && secondScan(), Promise.reject(new Error("rpc down"))) } as never;
    let handled: () => void = () => {};
    const afterAdvance = new Promise<void>((r) => (handled = r));
    const base = h.deps().log;
    const log = { ...base, info: (event: string, fields?: Record<string, unknown>) => (event === "outbox" && fields?.["key"] === "after" && handled(), base.info(event, fields)), child: () => log };
    const worker = createWorker(h.deps({ clock, log, observer: boom, outboxIntervalMs: 10, pollIntervalMs: 10, retentionIntervalMs: 3_600_000 }));
    try {
      await twoScans; // one full poll pass has failed
      clock.advance(31_000); // past the poll limit (3 x 10 ms + the 30 s handler timeout)
      await enqueue(h, "mystery.topic", "after", {});
      await afterAdvance; // an outbox pass ran at the advanced time
    } finally {
      await worker.stop(); // the pass's heartbeat has run once stop resolves
    }
    expect(worker.health.status()).toEqual({ ok: false, stale: ["poll"] });
    const rows = await h.t.owner<{ name: string }[]>`select name from worker_heartbeats order by name`;
    expect(rows.map((r) => r.name)).toContain("outbox");
    expect(rows.map((r) => r.name)).not.toContain("poll");
  });

  it("each loop upserts its heartbeat after a pass; health tolerates one slow handler but not a stall", async () => {
    // The sanctions pass reads risk_settings, and the fake list outlives each test.
    await seedConfig(h);
    await createFakeSanctionsSource({ db: h.t.db }).reset();
    const clock = new FixedClock(new Date("2026-06-01T00:00:00Z"));
    const worker = createWorker(h.deps({ clock, outboxIntervalMs: 10, pollIntervalMs: 10, payoutPollIntervalMs: 10, kycPollIntervalMs: 10, sanctionsIntervalMs: 10, statementsIntervalMs: 10, retentionIntervalMs: 10 }));
    try {
      await until(async () => {
        const rows = await h.t.owner<{ name: string }[]>`select name from worker_heartbeats`;
        return ["outbox", "poll", "payouts", "transfers", "kyc", "sanctions", "statements", "retention"].every((n) => rows.some((r) => r.name === n));
      });
    } finally {
      await worker.stop();
    }
    // Ticks are frozen at the fixed clock now. Limits: 3 x 10 ms + the 30 s handler timeout, and 3 x 10 ms + the
    // 180 s pass timeout for the sanctions loop.
    expect(worker.health.status()).toEqual({ ok: true, stale: [] });
    clock.advance(20_000);
    expect(worker.health.status().ok).toBe(true);
    clock.advance(20_000);
    expect(worker.health.status()).toEqual({ ok: false, stale: ["outbox", "poll", "payouts", "transfers", "kyc", "statements"] });
    clock.advance(150_000);
    expect(worker.health.status()).toEqual({ ok: false, stale: ["outbox", "poll", "payouts", "transfers", "kyc", "sanctions", "statements"] });
  });
});
