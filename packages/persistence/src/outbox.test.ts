import { describe, expect, it } from "vitest";
import { createDb, type Db } from "./db.js";
import { claimBatch, complete, defer, fail, type OutboxMessage } from "./outbox.js";
import { APP_LOGIN, APP_PASSWORD, testDbNames, urlFor } from "./test/config.js";
import { useTestDb } from "./test/harness.js";

const ctx = useTestDb();

const LEASE = { limit: 10, leaseMs: 60_000, workerId: "w1" };

async function enqueue(n: number, topic = "t"): Promise<void> {
  await ctx.uow.run(async (r) => {
    for (let i = 0; i < n; i++) await r.outbox.enqueue({ topic, key: `k${i}`, payload: { i } });
  });
}

async function row(id: string) {
  const [r] = await ctx.owner<
    { status: string; attempts: number; last_error: string | null; leased: boolean; delay_s: number }[]
  >`select status, attempts, last_error, leased_until is not null as leased,
           extract(epoch from available_at - now())::float8 as delay_s
    from outbox where id = ${id}`;
  if (!r) throw new Error(`no outbox row ${id}`);
  return r;
}

/** Makes the message due now (as if its backoff had elapsed), in DB time. */
async function makeDue(id: string): Promise<void> {
  await ctx.owner`update outbox set available_at = now() where id = ${id}`;
}

async function claimOne(db: Db = ctx.db): Promise<OutboxMessage> {
  const [m, ...rest] = await claimBatch(db, LEASE);
  if (!m || rest.length) throw new Error(`expected exactly one claim, got ${rest.length + (m ? 1 : 0)}`);
  return m;
}

describe("OutboxRepo.enqueue", () => {
  it("enqueue inside a rolled-back transaction leaves nothing", async () => {
    await expect(
      ctx.uow.run(async (r) => {
        await r.outbox.enqueue({ topic: "t", key: "k", payload: { a: 1 } });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const [c] = await ctx.owner<{ n: number }[]>`select count(*)::int as n from outbox`;
    expect(c?.n).toBe(0);
  });

  it("duplicate topic+key enqueues once", async () => {
    await ctx.uow.run(async (r) => {
      await r.outbox.enqueue({ topic: "t", key: "k", payload: { v: 1 } });
      await r.outbox.enqueue({ topic: "t", key: "k", payload: { v: 2 } });
    });
    await ctx.uow.run((r) => r.outbox.enqueue({ topic: "t", key: "k", payload: { v: 3 } }));
    await ctx.uow.run((r) => r.outbox.enqueue({ topic: "other", key: "k", payload: { v: 4 } }));
    const rows = await ctx.owner<{ topic: string; payload: unknown }[]>`
      select topic, payload from outbox order by topic`;
    expect(rows).toEqual([
      { topic: "other", payload: { v: 4 } },
      { topic: "t", payload: { v: 1 } },
    ]);
  });

  it("round-trips a JSON payload and rejects bigint values", async () => {
    const payload = { s: "x", n: 1.5, b: true, z: null, arr: [1, { deep: "y" }], amount: "400000000" };
    await ctx.uow.run((r) => r.outbox.enqueue({ topic: "t", key: "k", payload }));
    const m = await claimOne();
    expect(m).toMatchObject({ topic: "t", key: "k", payload, attempts: 0 });
    const [typed] = await ctx.owner<{ t: string }[]>`select jsonb_typeof(payload) as t from outbox`;
    expect(typed?.t).toBe("object");

    await expect(
      ctx.uow.run((r) => r.outbox.enqueue({ topic: "t", key: "big", payload: { nested: { amount: 1n } } })),
    ).rejects.toThrow(/bigint/i);
  });
});

describe("outbox ownership fencing", () => {
  it("a worker whose lease was taken over cannot complete, fail or defer the message", async () => {
    await enqueue(1);
    const short = { limit: 10, leaseMs: 200, workerId: "A" };
    const [a] = await claimBatch(ctx.db, short);
    if (!a) throw new Error("no claim");
    await new Promise((r) => setTimeout(r, 400));
    const [b] = await claimBatch(ctx.db, { ...short, workerId: "B", leaseMs: 60_000 });
    expect(b?.id).toBe(a.id);

    await complete(ctx.db, a.id, "A"); // late: no-op
    expect(await fail(ctx.db, a.id, "late", { maxAttempts: 1, workerId: "A" })).toBe("lost");
    await defer(ctx.db, a.id, 5000, "A");
    expect(await row(a.id)).toMatchObject({ status: "pending", attempts: 0, last_error: null, leased: true });

    await complete(ctx.db, a.id, "B");
    expect((await row(a.id)).status).toBe("done");
  });
});

describe("outbox worker", () => {
  it("claims only due, unleased messages, oldest first", async () => {
    await ctx.uow.run(async (r) => {
      await r.outbox.enqueue({ topic: "t", key: "later", payload: {}, availableAt: new Date(Date.now() + 3_600_000) });
      await r.outbox.enqueue({ topic: "t", key: "b", payload: {}, availableAt: new Date(Date.now() - 1_000) });
      await r.outbox.enqueue({ topic: "t", key: "a", payload: {}, availableAt: new Date(Date.now() - 2_000) });
    });
    const claimed = await claimBatch(ctx.db, LEASE);
    expect(claimed.map((m) => m.key)).toEqual(["a", "b"]);
    expect(await claimBatch(ctx.db, LEASE)).toEqual([]);
  });

  it("two concurrent claimers never receive the same message", async () => {
    await enqueue(50);
    // A second, independent pool: the claimers run on separate connections, genuinely in parallel.
    const other = createDb(urlFor(testDbNames().worker, { name: APP_LOGIN, password: APP_PASSWORD }));
    try {
      const claimer = async (db: Db, workerId: string): Promise<string[]> => {
        const ids: string[] = [];
        for (;;) {
          const batch = await claimBatch(db, { limit: 3, leaseMs: 60_000, workerId });
          if (batch.length === 0) return ids;
          ids.push(...batch.map((m) => m.id));
        }
      };
      const [a, b] = await Promise.all([claimer(ctx.db, "a"), claimer(other, "b")]);
      const setA = new Set(a);
      const setB = new Set(b);
      expect(setA.size).toBe(a.length);
      expect(setB.size).toBe(b.length);
      expect(new Set([...a, ...b]).size).toBe(50);
      expect(a.filter((id) => setB.has(id))).toEqual([]);
    } finally {
      await other.$client.end();
    }
  });

  it("complete marks a message done and it is never claimed again", async () => {
    await enqueue(1);
    const m = await claimOne();
    await complete(ctx.db, m.id, "w1");
    await makeDue(m.id);
    await ctx.owner`update outbox set leased_until = null where id = ${m.id}`;
    expect(await claimBatch(ctx.db, LEASE)).toEqual([]);
    expect((await row(m.id)).status).toBe("done");
  });

  it("fail backs off and dead-letters at maxAttempts=3", async () => {
    await enqueue(1);
    const opts = { maxAttempts: 3 };

    const first = await claimOne();
    expect(first.attempts).toBe(0);
    expect(await fail(ctx.db, first.id, "e1", { ...opts, workerId: "w1" })).toBe("pending");
    let r = await row(first.id);
    expect(r).toMatchObject({ status: "pending", attempts: 1, last_error: "e1", leased: false });
    expect(r.delay_s).toBeGreaterThan(1.5); // 2^1 s, minus the time since fail()
    expect(r.delay_s).toBeLessThanOrEqual(2);
    expect(await claimBatch(ctx.db, LEASE)).toEqual([]); // backing off

    await makeDue(first.id);
    const second = await claimOne();
    expect(second.attempts).toBe(1);
    expect(await fail(ctx.db, second.id, "e2", { ...opts, workerId: "w1" })).toBe("pending");
    r = await row(first.id);
    expect(r).toMatchObject({ status: "pending", attempts: 2, last_error: "e2", leased: false });
    expect(r.delay_s).toBeGreaterThan(3.5); // 2^2 s
    expect(r.delay_s).toBeLessThanOrEqual(4);

    await makeDue(first.id);
    const third = await claimOne();
    expect(third.attempts).toBe(2);
    expect(await fail(ctx.db, third.id, "e3", { ...opts, workerId: "w1" })).toBe("dead"); // the caller learns it dead-lettered
    r = await row(first.id);
    expect(r).toMatchObject({ status: "dead", attempts: 3, last_error: "e3", leased: false });

    await makeDue(first.id);
    expect(await claimBatch(ctx.db, LEASE)).toEqual([]);
  });

  it("fail waits as long as the caller asks, and still dead-letters at maxAttempts", async () => {
    await enqueue(1);
    const m = await claimOne();
    expect(await fail(ctx.db, m.id, "e1", { maxAttempts: 2, workerId: "w1", retryInMs: 4 * 3_600_000 })).toBe("pending");
    const r = await row(m.id);
    expect(r).toMatchObject({ status: "pending", attempts: 1, last_error: "e1", leased: false });
    expect(r.delay_s).toBeGreaterThan(4 * 3600 - 1);
    expect(r.delay_s).toBeLessThanOrEqual(4 * 3600);
    await makeDue(m.id);
    const again = await claimOne();
    expect(await fail(ctx.db, again.id, "e2", { maxAttempts: 2, workerId: "w1", retryInMs: 4 * 3_600_000 })).toBe("dead");
  });

  it("caps backoff at 15 minutes", async () => {
    await enqueue(1);
    const m = await claimOne();
    await ctx.owner`update outbox set attempts = 5000 where id = ${m.id}`;
    await fail(ctx.db, m.id, "e", { maxAttempts: 10_000, workerId: "w1" });
    const r = await row(m.id);
    expect(r).toMatchObject({ status: "pending", attempts: 5001 });
    expect(r.delay_s).toBeGreaterThan(899);
    expect(r.delay_s).toBeLessThanOrEqual(900);
  });

  it("defer reschedules without counting an attempt", async () => {
    await enqueue(1);
    const m = await claimOne();
    await fail(ctx.db, m.id, "e1", { maxAttempts: 5, workerId: "w1" });
    await makeDue(m.id);
    const claimed = await claimOne();
    expect(claimed.attempts).toBe(1);

    await defer(ctx.db, claimed.id, 1000, "w1");
    const r = await row(claimed.id);
    expect(r).toMatchObject({ status: "pending", attempts: 1, last_error: "e1", leased: false });
    expect(r.delay_s).toBeGreaterThan(0.5);
    expect(r.delay_s).toBeLessThanOrEqual(1);
    const [lease] = await ctx.owner<{ leased_by: string | null }[]>`select leased_by from outbox where id = ${m.id}`;
    expect(lease?.leased_by).toBeNull();
    expect(await claimBatch(ctx.db, LEASE)).toEqual([]); // not due yet

    await new Promise((resolve) => setTimeout(resolve, 1100));
    const again = await claimOne();
    expect(again).toMatchObject({ id: m.id, attempts: 1 });
  });

  it("defer is a no-op on done or dead messages", async () => {
    await enqueue(2);
    const [a, b] = await claimBatch(ctx.db, LEASE);
    if (!a || !b) throw new Error("expected two claims");
    await complete(ctx.db, a.id, "w1");
    await fail(ctx.db, b.id, "boom", { maxAttempts: 1, workerId: "w1" });
    const before = await ctx.owner`select id, status, attempts, available_at, leased_until from outbox order by id`;

    await defer(ctx.db, a.id, 1000, "w1");
    await defer(ctx.db, b.id, 1000, "w1");

    const after = await ctx.owner`select id, status, attempts, available_at, leased_until from outbox order by id`;
    expect(after).toEqual(before);
    expect((await row(a.id)).status).toBe("done");
    expect((await row(b.id)).status).toBe("dead");
  });

  it("complete clears the lease holder", async () => {
    await enqueue(1);
    const m = await claimOne();
    await complete(ctx.db, m.id, "w1");
    const [r] = await ctx.owner<{ leased_by: string | null; leased_until: Date | null }[]>`
      select leased_by, leased_until from outbox where id = ${m.id}`;
    expect(r).toEqual({ leased_by: null, leased_until: null });
  });

  it("validates lease and defer durations", async () => {
    await enqueue(1);
    const m = await claimOne();
    await expect(claimBatch(ctx.db, { ...LEASE, leaseMs: 3_600_001 })).rejects.toThrow(RangeError);
    await expect(claimBatch(ctx.db, { ...LEASE, leaseMs: 0 })).rejects.toThrow(RangeError);
    await expect(defer(ctx.db, m.id, 0, "w1")).rejects.toThrow(RangeError);
    await expect(defer(ctx.db, m.id, 86_400_001, "w1")).rejects.toThrow(RangeError);
    await expect(defer(ctx.db, m.id, 1.5, "w1")).rejects.toThrow(RangeError);
    // The bounds themselves are accepted and do not overflow.
    await defer(ctx.db, m.id, 86_400_000, "w1");
    expect((await row(m.id)).delay_s).toBeGreaterThan(86_399);
    await enqueue(1, "u");
    expect(await claimBatch(ctx.db, { ...LEASE, leaseMs: 3_600_000 })).toHaveLength(1);
  });

  it("the app role cannot delete outbox rows", async () => {
    await enqueue(1);
    await expect(ctx.db.$client`delete from outbox`).rejects.toMatchObject({ code: "42501" });
  });

  it("expired lease is claimable again", async () => {
    await enqueue(1);
    const short = { limit: 10, leaseMs: 200, workerId: "w1" };
    const [m] = await claimBatch(ctx.db, short);
    expect(m).toBeDefined();
    expect(await claimBatch(ctx.db, { ...short, workerId: "w2" })).toEqual([]); // still leased
    await new Promise((resolve) => setTimeout(resolve, 300));
    const again = await claimBatch(ctx.db, { ...short, workerId: "w2" });
    expect(again.map((x) => x.id)).toEqual([m?.id]);
    expect(again[0]?.attempts).toBe(0);
  });
});

describe("claimBatch lanes", () => {
  it("one lane takes only its topics, the other everything else", async () => {
    await enqueue(2, "money");
    await enqueue(3, "notify.push");
    const rest = await claimBatch(ctx.db, { ...LEASE, except: ["notify.push"] });
    expect(rest.map((m) => m.topic)).toEqual(["money", "money"]);
    const push = await claimBatch(ctx.db, { ...LEASE, workerId: "w2", only: ["notify.push"] });
    expect(push.map((m) => m.topic)).toEqual(["notify.push", "notify.push", "notify.push"]);
  });
});
