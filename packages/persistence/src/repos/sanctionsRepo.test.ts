import type { SanctionsListVersion } from "@settle/ports";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { sanctionsFixture, useTestDb } from "../test/index.js";
import { createSanctionsRepo, SANCTIONS_REFRESH_LOCK_ID } from "./sanctionsRepo.js";

const t = useTestDb();

const V1: SanctionsListVersion = { lastModified: "Mon, 07 Dec 2026 10:00:00 GMT", digest: null, publishDate: "12/07/2026" };
const V2: SanctionsListVersion = { lastModified: "Tue, 08 Dec 2026 10:00:00 GMT", digest: "SHA-256=abc=", publishDate: "12/08/2026" };
const counts = (rows: unknown[], evm = rows.length) => ({ address: rows.length, evm });

async function dbError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const cause = (e as { cause?: { message?: string } }).cause;
    return cause?.message ?? (e as Error).message;
  }
  throw new Error("expected the database to refuse");
}

const addresses = async () => (await t.owner<{ address: string }[]>`select address from sanctioned_addresses order by address`).map((r) => r.address);
const stateRow = async () =>
  (await t.owner<{ address_count: number; evm_count: number; last_modified: string | null; digest: string | null; publish_date: string | null; loaded_at: Date; checked_at: Date }[]>`
    select address_count, evm_count, last_modified, digest, publish_date, loaded_at, checked_at from sanctions_list_state`)[0];

describe("SanctionsRepo", () => {
  it("replaceList swaps the whole list in one transaction", async () => {
    const old = sanctionsFixture(1000);
    await t.uow.run((r) => r.sanctions.replaceList(old, V1, counts(old)));
    expect(await t.uow.run((r) => r.sanctions.state())).toMatchObject({ version: V1, addressCount: 1000, evmCount: 1000 });

    const fresh = [...sanctionsFixture(1100, 5000), { address: "TXN3hVukebhyYR31YPCYd7aJAvmUeXu1ab", symbols: ["TRX", "USDT"], sdnUids: [58287] }];
    await t.uow.run((r) => r.sanctions.replaceList(fresh, V2, counts(fresh, 1100)));
    const now = await addresses();
    expect(now).toHaveLength(1101);
    expect(now).not.toContain(old[0]?.address);
    expect(now).toContain(fresh[0]?.address);
    expect(await t.uow.run((r) => r.sanctions.state())).toMatchObject({ version: V2, addressCount: 1101, evmCount: 1100 });
    const [tron] = await t.owner<{ symbols: string[]; sdn_uids: number[] }[]>`select symbols, sdn_uids from sanctioned_addresses where address = 'TXN3hVukebhyYR31YPCYd7aJAvmUeXu1ab'`;
    expect(tron).toEqual({ symbols: ["TRX", "USDT"], sdn_uids: [58287] });
  });

  it("a failed replace leaves the old list", async () => {
    const old = sanctionsFixture(1000);
    await t.uow.run((r) => r.sanctions.replaceList(old, V1, counts(old)));
    const before = await stateRow();
    // A duplicate address in the middle of the new rows: the insert fails after the delete has run.
    const fresh = sanctionsFixture(1200, 9000);
    fresh.splice(600, 0, { address: `0x${(9010).toString(16).padStart(40, "0")}`, symbols: ["ETH"], sdnUids: [1] });
    await expect(t.uow.run((r) => r.sanctions.replaceList(fresh, V2, counts(fresh)))).rejects.toThrow();
    expect(await addresses()).toEqual(old.map((r) => r.address).sort());
    expect(await stateRow()).toEqual(before);
  });

  it("a list state with no addresses is refused by the database", async () => {
    expect(await dbError(t.uow.run((r) => r.sanctions.replaceList([], V1, { address: 0, evm: 0 })))).toMatch(/sanctions_list_state_address_count_check/);
    // More EVM addresses than addresses, a second state row and a negative EVM count are refused too.
    const rows = sanctionsFixture(1);
    expect(await dbError(t.uow.run((r) => r.sanctions.replaceList(rows, V1, { address: 1, evm: 2 })))).toMatch(/"sanctions_list_state_check"/);
    expect(await dbError(t.owner`insert into sanctions_list_state (id, address_count, evm_count, loaded_at, checked_at) values (2, 1, 0, now(), now())`)).toMatch(/sanctions_list_state_id_check/);
    expect(await dbError(t.owner`insert into sanctions_list_state (id, address_count, evm_count, loaded_at, checked_at) values (1, 1, -1, now(), now())`)).toMatch(/"sanctions_list_state_check"/);
    expect(await dbError(t.owner`insert into sanctioned_addresses (address, symbols, sdn_uids) values ('T1', '{}', '{}')`)).toMatch(/symbols_check/);
    expect(await dbError(t.owner`insert into sanctioned_addresses (address, symbols, sdn_uids) values ('', '{ETH}', '{1}')`)).toMatch(/address_check/);
  });

  it("a 0x address must be stored lowercase", async () => {
    for (const address of [`0x${"AB".repeat(20)}`, "0XAbCdEf", "0xDEADBEEF"]) {
      expect(await dbError(t.owner`insert into sanctioned_addresses (address, symbols, sdn_uids) values (${address}, '{ETH}', '{1}')`)).toMatch(/sanctioned_addresses_address_check/);
    }
    await t.owner`insert into sanctioned_addresses (address, symbols, sdn_uids) values (${`0x${"ab".repeat(20)}`}, '{ETH}', '{1}'), ('0xdeadbeef', '{ETH}', '{2}')`;
    // Everything else is stored as listed, in any case.
    await t.owner`insert into sanctioned_addresses (address, symbols, sdn_uids) values ('6wjqWWra8ombzaw6VHrG5xpQ972jCYF6bbHiFCbWmr4U', '{SOL}', '{3}'), ('bc1qardcxz845jw83vgfvcmewhuxa0ag9gchjwmcfd', '{XBT}', '{4}')`;
    expect(await addresses()).toHaveLength(4);
  });

  it("a 40-hex-digit address without 0x is refused by the database", async () => {
    for (const address of ["ab".repeat(20), "AB".repeat(20), "aC4cC4B68ea24BbFAAC8fD127B67Ed445ACcCE22"]) {
      expect(await dbError(t.owner`insert into sanctioned_addresses (address, symbols, sdn_uids) values (${address}, '{ETH}', '{1}')`)).toMatch(/sanctioned_addresses_address_check/);
    }
    // 39 or 41 hex digits are not an EVM address: stored as listed.
    await t.owner`insert into sanctioned_addresses (address, symbols, sdn_uids) values (${"a".repeat(39)}, '{XBT}', '{1}'), (${"a".repeat(41)}, '{XBT}', '{2}')`;
  });

  it("the state's times come from the database clock", async () => {
    const repo = (tx: Parameters<typeof createSanctionsRepo>[0]) => createSanctionsRepo(tx);
    // Neither write takes a time.
    expect(createSanctionsRepo.length).toBe(1);
    const rows = sanctionsFixture(1000);
    const nowAt = async (tx: Parameters<typeof createSanctionsRepo>[0]) => (await tx.execute<{ now: string }>(sql`select now()::text as now`))[0]?.now;
    const loadedNow = await t.db.transaction(async (tx) => {
      await repo(tx).replaceList(rows, V1, counts(rows));
      return nowAt(tx);
    });
    const [loaded] = await t.owner<{ l: string; c: string }[]>`select loaded_at::text as l, checked_at::text as c from sanctions_list_state`;
    expect(loaded).toEqual({ l: loadedNow, c: loadedNow });

    await t.owner`update sanctions_list_state set loaded_at = now() - interval '3 hours', checked_at = now() - interval '2 hours'`;
    const state = await t.uow.run((r) => r.sanctions.state());
    const [age] = await t.owner<{ ms: number }[]>`select (extract(epoch from now() - checked_at) * 1000)::float8 as ms from sanctions_list_state`;
    expect(Math.abs((state?.ageMs ?? 0) - (age?.ms ?? -1))).toBeLessThan(5_000);
    expect(state?.ageMs).toBeGreaterThan(7_190_000);
    // The load's age, from loaded_at, in the same query: three hours.
    expect(state?.loadedAgeMs).toBeGreaterThan(10_790_000);
    expect(state?.loadedAgeMs).toBeLessThan(10_900_000);

    const checkedNow = await t.db.transaction(async (tx) => {
      await repo(tx).markChecked();
      return nowAt(tx);
    });
    const [checked] = await t.owner<{ c: string; older: boolean }[]>`select checked_at::text as c, loaded_at < checked_at as older from sanctions_list_state`;
    expect(checked).toEqual({ c: checkedNow, older: true });
    expect((await t.uow.run((r) => r.sanctions.state()))?.ageMs).toBeLessThan(5_000);
  });

  it("markChecked never moves checked_at before loaded_at", async () => {
    const rows = sanctionsFixture(1000);
    await t.uow.run((r) => r.sanctions.replaceList(rows, V1, counts(rows)));
    // A database clock that stepped back: the list was loaded "an hour from now".
    await t.owner`update sanctions_list_state set loaded_at = now() + interval '1 hour', checked_at = now() + interval '1 hour'`;
    await t.uow.run((r) => r.sanctions.markChecked());
    const [s] = await t.owner<{ same: boolean }[]>`select checked_at = loaded_at as same from sanctions_list_state`;
    expect(s?.same).toBe(true);
    expect(await dbError(t.owner`update sanctions_list_state set checked_at = loaded_at - interval '1 second'`)).toMatch(/"sanctions_list_state_check1"/);
  });

  it("lockForRefresh serialises two transactions", async () => {
    const order: string[] = [];
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    let firstHolds: () => void = () => {};
    const firstLocked = new Promise<void>((r) => (firstHolds = r));
    const first = t.uow.run(async (r) => {
      await r.sanctions.lockForRefresh(30_000);
      order.push("first locked");
      firstHolds();
      await held;
      order.push("first commits");
    });
    await firstLocked;
    const second = t.uow.run(async (r) => {
      await r.sanctions.lockForRefresh(30_000);
      order.push("second locked");
    });
    // The second is parked on the lock until the first transaction ends.
    const [waiting] = await t.owner<{ n: number }[]>`
      select count(*)::int as n from pg_locks where locktype = 'advisory' and objid = ${SANCTIONS_REFRESH_LOCK_ID} and not granted`;
    const deadline = Date.now() + 5_000;
    let n = waiting?.n ?? 0;
    while (n === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
      n = (await t.owner<{ n: number }[]>`select count(*)::int as n from pg_locks where locktype = 'advisory' and objid = ${SANCTIONS_REFRESH_LOCK_ID} and not granted`)[0]?.n ?? 0;
    }
    expect(n).toBe(1);
    expect(order).toEqual(["first locked"]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["first locked", "first commits", "second locked"]);
  });

  it("lockForRefresh waits at most waitMs, then answers false with the transaction still usable", async () => {
    // The bound covers only the wait for the lock: once it is held, the session's own lock_timeout is back.
    const timeout = async (tx: Parameters<typeof createSanctionsRepo>[0]) => (await tx.execute<{ t: string }>(sql`select current_setting('lock_timeout') as t`))[0]?.t;
    await t.db.transaction(async (tx) => {
      const before = await timeout(tx);
      expect(await createSanctionsRepo(tx).lockForRefresh(30_000)).toBe(true);
      expect(await timeout(tx)).toBe(before);
    });
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    let holds: () => void = () => {};
    const holding = new Promise<void>((r) => (holds = r));
    const holder = t.owner.begin(async (q) => {
      await q`select pg_advisory_xact_lock(${SANCTIONS_REFRESH_LOCK_ID}::bigint)`;
      holds();
      await held;
    });
    await holding;
    try {
      const started = Date.now();
      const out = await t.uow.run(async (r) => {
        const got = await r.sanctions.lockForRefresh(200);
        // The transaction goes on after the timeout: a read still works.
        return { got, state: await r.sanctions.state() };
      });
      expect(out).toEqual({ got: false, state: null });
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      release();
      await holder;
    }
    await expect(t.uow.run((r) => r.sanctions.lockForRefresh(0))).rejects.toThrow(/waitMs/);
    await expect(t.uow.run((r) => r.sanctions.lockForRefresh(1.5))).rejects.toThrow(/waitMs/);
  });

  it("the app role can read and replace the list", async () => {
    const rows = sanctionsFixture(1000);
    await t.uow.run(async (r) => {
      expect(await r.sanctions.state()).toBeNull();
      await r.sanctions.replaceList(rows, V1, counts(rows));
      await r.sanctions.markChecked();
    });
    await t.uow.run((r) => r.sanctions.replaceList(rows.slice(0, 1000), V2, counts(rows)));
    const first = `0x${"0".repeat(39)}1`;
    expect(await t.uow.run((r) => r.sanctions.isListed(first))).toBe(true);
    expect(await t.uow.run((r) => r.sanctions.isListed(first.toUpperCase()))).toBe(false);
    expect(await t.uow.run((r) => r.sanctions.isListed(`0x${"f".repeat(40)}`))).toBe(false);
    // The app role cannot rewrite a listed row in place or empty the table wholesale.
    const app = t.db.$client;
    await expect(app`update sanctioned_addresses set symbols = '{XBT}'`).rejects.toMatchObject({ code: "42501" });
    await expect(app`truncate sanctioned_addresses`).rejects.toMatchObject({ code: "42501" });
    await expect(app`delete from sanctions_list_state`).rejects.toMatchObject({ code: "42501" });
  });
});
