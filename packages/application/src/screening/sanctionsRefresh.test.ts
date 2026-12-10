import { createFakeSanctionsSource, FixedClock, memoryStore, type FakeSanctionsSource } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { ErrorReporter, Logger, SanctionsEntry, SanctionsListSource, SanctionsListVersion } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { createSanctionsListScreening } from "./sanctionsList.js";
import { addressFamily, normalizeSanctionedAddress, refreshSanctionsList, SANCTIONS_LOCK_WAIT_MS } from "./sanctionsRefresh.js";

const t = useTestDb();

const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const CHECKSUMMED = "0xaC4cC4B68ea24BbFAAC8fD127B67Ed445ACcCE22";
const TRON = "TXN3hVukebhyYR31YPCYd7aJAvmUeXu1ab";
const SOLANA = "6wjqWWra8ombzaw6VHrG5xpQ972jCYF6bbHiFCbWmr4U";

let source: FakeSanctionsSource;
let logs: Array<{ level: string; event: string; fields: Record<string, unknown> | undefined }>;
let captured: Array<{ err: unknown; context: Record<string, unknown> | undefined }>;
let riskVersion: number;

const log: Logger = {
  info: (event, fields) => void logs.push({ level: "info", event, fields }),
  warn: (event, fields) => void logs.push({ level: "warn", event, fields }),
  error: (event, fields) => void logs.push({ level: "error", event, fields }),
  child: () => log,
};
const reporter: ErrorReporter = { capture: (err, context) => void captured.push({ err, context }), message: () => {} };

async function risk(over: Partial<typeof RISK> = {}) {
  riskVersion += 1;
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values ('risk_settings', ${riskVersion}, ${t.owner.json({ ...RISK, ...over } as never)}, '1970-01-01', 'seed', 'test')`;
}

beforeEach(async () => {
  source = createFakeSanctionsSource({ store: memoryStore() });
  logs = [];
  captured = [];
  riskVersion = 0;
  await risk();
});

const deps = (over: { source?: SanctionsListSource; lockWaitMs?: number } = {}) => ({ uow: t.uow, log, reporter, source: over.source ?? source, ...(over.lockWaitMs ? { lockWaitMs: over.lockWaitMs } : {}) });
const evm = (n: number, from = 1): SanctionsEntry[] => Array.from({ length: n }, (_, i) => ({ address: `0x${(from + i).toString(16).padStart(40, "0")}`, symbol: "ETH", sdnUid: from + i }));
const tron = (n: number, from = 1): SanctionsEntry[] => Array.from({ length: n }, (_, i) => ({ address: `T${String(from + i).padStart(33, "x")}`, symbol: "TRX", sdnUid: 100_000 + from + i }));
let versionSeq = 0;
const version = (publishDate = "12/08/2026"): SanctionsListVersion => ({ lastModified: `v${++versionSeq}`, digest: null, publishDate });
const stored = async () => (await t.owner<{ address: string }[]>`select address from sanctioned_addresses order by address`).map((r) => r.address);
const state = () => t.uow.run((r) => r.sanctions.state());
const events = (event: string) => logs.filter((l) => l.event === event);

/** Loads `entries` as the stored list (through a clean pass). */
async function seed(entries: SanctionsEntry[]): Promise<void> {
  await source.setList(entries, version());
  expect(await refreshSanctionsList(deps())).toBe(true);
}

describe("normalizeSanctionedAddress and addressFamily", () => {
  it("an EVM address listed without 0x is stored with it and blocks", async () => {
    const hex = "AbC0000000000000000000000000000000000dEf";
    expect(normalizeSanctionedAddress(hex)).toBe("0xabc0000000000000000000000000000000000def");
    expect(normalizeSanctionedAddress(`  0X${hex}  `)).toBe("0xabc0000000000000000000000000000000000def");
    expect(normalizeSanctionedAddress(CHECKSUMMED)).toBe(CHECKSUMMED.toLowerCase());
    // Any other 0x string is lowercased; everything else is kept as listed (trimmed).
    expect(normalizeSanctionedAddress("0XDeadBeef")).toBe("0xdeadbeef");
    expect(normalizeSanctionedAddress(` ${TRON} `)).toBe(TRON);
    expect(normalizeSanctionedAddress(SOLANA)).toBe(SOLANA);
    expect(normalizeSanctionedAddress("a".repeat(41))).toBe("a".repeat(41));
    expect(addressFamily("0xabc0000000000000000000000000000000000def")).toBe("evm");
    expect(addressFamily("0xdeadbeef")).toBe("other");
    expect(addressFamily(TRON)).toBe("other");

    await seed([...evm(1000), { address: hex, symbol: "ETH", sdnUid: 7 }]);
    expect(await stored()).toContain("0xabc0000000000000000000000000000000000def");
    const screening = createSanctionsListScreening({ uow: t.uow, log });
    expect(await screening.screenAddress({ chain: "base", address: "0xABC0000000000000000000000000000000000DEF" })).toEqual({ kind: "ok", value: { result: "blocked" } });
  });
});

describe("refreshSanctionsList", () => {
  it("a changed list is loaded and the pass is clean", async () => {
    expect(await refreshSanctionsList(deps())).toBe(true);
    expect(await stored()).toHaveLength(1000);
    expect(await state()).toMatchObject({ version: { lastModified: "fake-1", digest: null, publishDate: "12/07/2026" }, addressCount: 1000, evmCount: 1000 });
    expect(events("sanctions.loaded")).toEqual([{ level: "info", event: "sanctions.loaded", fields: { count: 1000, evm: 1000, publishDate: "12/07/2026", unrecognisedIds: 0, oddHex: 0 } }]);
    expect(captured).toEqual([]);
  });

  it("an unchanged list only moves checked_at", async () => {
    expect(await refreshSanctionsList(deps())).toBe(true);
    await t.owner`update sanctions_list_state set loaded_at = now() - interval '3 hours', checked_at = now() - interval '2 hours'`;
    const [before] = await t.owner<{ loaded_at: Date }[]>`select loaded_at from sanctions_list_state`;
    expect(await refreshSanctionsList(deps())).toBe(true);
    const [after] = await t.owner<{ loaded_at: Date; fresh: boolean }[]>`select loaded_at, checked_at > now() - interval '1 minute' as fresh from sanctions_list_state`;
    expect(after?.loaded_at).toEqual(before?.loaded_at);
    expect(after?.fresh).toBe(true);
    expect(events("sanctions.loaded")).toHaveLength(1);
  });

  it("two passes with versions whose lastModified is null both replace the list", async () => {
    const v = { lastModified: null, digest: null, publishDate: "12/07/2026" };
    await source.setList(evm(1000), v);
    expect(await refreshSanctionsList(deps())).toBe(true);
    expect(await refreshSanctionsList(deps())).toBe(true);
    expect(events("sanctions.loaded")).toHaveLength(2);
  });

  it("a list of 999 addresses is refused and the old list stays", async () => {
    await seed(evm(1000));
    const before = await stored();
    await source.setList(evm(999, 5000), version());
    expect(await refreshSanctionsList(deps())).toBe(false);
    expect(await stored()).toEqual(before);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.err).toEqual(new Error("sanctions list refused"));
    expect(captured[0]?.context).toEqual({ count: 999, previous: 1000, evm: 999, previousEvm: 1000 });
    expect(events("sanctions.list_refused").map((l) => l.fields)).toEqual([{ count: 999, previous: 1000, evm: 999, previousEvm: 1000, unrecognisedIds: 0, oddHex: 0 }]);

    // With nothing stored yet the floor holds too.
    await t.owner`delete from sanctioned_addresses`;
    await t.owner`delete from sanctions_list_state`;
    expect(await refreshSanctionsList(deps())).toBe(false);
    expect(await state()).toBeNull();
    expect(captured[1]?.context).toEqual({ count: 999, previous: 0, evm: 999, previousEvm: 0 });
  });

  it("counts unique addresses after normalising and merging", async () => {
    // 1,000 entries, but two are the same EVM address in another case: 999 unique, refused.
    const list = [...evm(999), { address: `0x${"0".repeat(39)}1`.toUpperCase().replace("0X", "0x"), symbol: "USDT", sdnUid: 1 }];
    await source.setList(list, version());
    expect(await refreshSanctionsList(deps())).toBe(false);
    expect(captured[0]?.context).toMatchObject({ count: 999 });
  });

  it("a drop over sanctionsMaxDropPct is refused on the total alone, with the EVM count steady", async () => {
    await seed([...tron(1850), ...evm(150)]);
    await source.setList([...tron(1449), ...evm(150)], version());
    expect(await refreshSanctionsList(deps())).toBe(false);
    expect(captured.at(-1)?.context).toEqual({ count: 1599, previous: 2000, evm: 150, previousEvm: 150 });
    expect(await stored()).toHaveLength(2000);
    await source.setList([...tron(1450), ...evm(150)], version());
    expect(await refreshSanctionsList(deps())).toBe(true);
    expect(await state()).toMatchObject({ addressCount: 1600, evmCount: 150 });
  });

  it("raising sanctionsMaxDropPct lets a large drop through", async () => {
    await seed([...tron(1850), ...evm(150)]);
    await source.setList([...tron(1050), ...evm(150)], version());
    expect(await refreshSanctionsList(deps())).toBe(false);
    expect(captured.at(-1)?.context).toEqual({ count: 1200, previous: 2000, evm: 150, previousEvm: 150 });
    await risk({ sanctionsMaxDropPct: 50 });
    expect(await refreshSanctionsList(deps())).toBe(true);
    expect(await state()).toMatchObject({ addressCount: 1200, evmCount: 150 });
  });

  it("lowering sanctionsMinAddresses lets a smaller list through", async () => {
    await source.setList(evm(999), version());
    expect(await refreshSanctionsList(deps())).toBe(false);
    await risk({ sanctionsMinAddresses: 900 });
    expect(await refreshSanctionsList(deps())).toBe(true);
    expect(await stored()).toHaveLength(999);
  });

  it("losing the EVM family is refused even when the total passes", async () => {
    await seed([...tron(1850), ...evm(150)]);
    expect(await state()).toMatchObject({ addressCount: 2000, evmCount: 150 });
    await source.setList(tron(1900), version());
    expect(await refreshSanctionsList(deps())).toBe(false);
    expect(captured.at(-1)?.context).toEqual({ count: 1900, previous: 2000, evm: 0, previousEvm: 150 });
    await source.setList([...tron(1781), ...evm(119)], version());
    expect(await refreshSanctionsList(deps())).toBe(false);
    expect(captured.at(-1)?.context).toEqual({ count: 1900, previous: 2000, evm: 119, previousEvm: 150 });
    await source.setList([...tron(1780), ...evm(120)], version());
    expect(await refreshSanctionsList(deps())).toBe(true);
    expect(await state()).toMatchObject({ addressCount: 1900, evmCount: 120 });
  });

  it("losing every EVM address is refused even when no drop limit applies", async () => {
    await risk({ sanctionsMaxDropPct: 100 });
    await seed([...tron(1850), ...evm(150)]);
    await source.setList(tron(1900), version());
    expect(await refreshSanctionsList(deps())).toBe(false);
    expect(captured.at(-1)?.context).toEqual({ count: 1900, previous: 2000, evm: 0, previousEvm: 150 });
    expect(await state()).toMatchObject({ addressCount: 2000, evmCount: 150 });
  });

  it("the EVM floor rounds down: 151 at 20% allows 120, not 119", async () => {
    await seed([...tron(1849), ...evm(151)]);
    await source.setList([...tron(1781), ...evm(119)], version());
    expect(await refreshSanctionsList(deps())).toBe(false);
    expect(captured.at(-1)?.context).toEqual({ count: 1900, previous: 2000, evm: 119, previousEvm: 151 });
    await source.setList([...tron(1780), ...evm(120)], version());
    expect(await refreshSanctionsList(deps())).toBe(true);
    expect(await state()).toMatchObject({ addressCount: 1900, evmCount: 120 });
  });

  it("a list with no EVM address is refused, on a first load too", async () => {
    await source.setList(tron(1200), version());
    expect(await refreshSanctionsList(deps())).toBe(false);
    expect(await state()).toBeNull();
    expect(captured).toEqual([{ err: new Error("sanctions list refused"), context: { count: 1200, previous: 0, evm: 0, previousEvm: 0 } }]);
    expect(events("sanctions.list_refused")).toHaveLength(1);
  });

  it("an address listed with no symbol is stored and screens blocked", async () => {
    const unnamed = `0x${"ab".repeat(20)}`;
    await seed([...evm(1000), { address: unnamed.toUpperCase().replace("0X", "0x"), symbol: "  ", sdnUid: 4242 }]);
    const rows = await t.owner<{ symbols: string[]; sdn_uids: number[] }[]>`select symbols, sdn_uids from sanctioned_addresses where address = ${unnamed}`;
    expect(rows).toEqual([{ symbols: ["UNKNOWN"], sdn_uids: [4242] }]);
    const screening = createSanctionsListScreening({ uow: t.uow, log });
    for (const chain of ["base", "ethereum", "bsc"] as const) {
      expect(await screening.screenAddress({ chain, address: unnamed }), chain).toEqual({ kind: "ok", value: { result: "blocked" } });
    }
  });

  it("a fetch that fails keeps the list and withholds the beat", async () => {
    await seed(evm(1000));
    const before = await stored();
    for (const how of ["unknown", "throw"] as const) {
      await source.failNext(how);
      expect(await refreshSanctionsList(deps())).toBe(false);
    }
    const rejecting: SanctionsListSource = { manifest: { provider: "x" }, fetchList: async () => ({ kind: "rejected", code: "X", message: "x" }) };
    expect(await refreshSanctionsList(deps({ source: rejecting }))).toBe(false);
    expect(events("sanctions.fetch_unavailable")).toHaveLength(3);
    expect(await stored()).toEqual(before);
    expect(captured).toEqual([]);
  });

  it("0x addresses are stored lowercase and others as listed", async () => {
    await seed([...evm(1000), { address: CHECKSUMMED, symbol: "ETH", sdnUid: 57118 }, { address: TRON, symbol: "TRX", sdnUid: 58287 }, { address: SOLANA, symbol: "SOL", sdnUid: 58287 }]);
    const all = await stored();
    expect(all).toContain(CHECKSUMMED.toLowerCase());
    expect(all).not.toContain(CHECKSUMMED);
    expect(all).toContain(TRON);
    expect(all).toContain(SOLANA);
    expect(await state()).toMatchObject({ addressCount: 1003, evmCount: 1001 });
  });

  it("an address under two symbols is one row with both symbols", async () => {
    await seed([
      ...evm(1000),
      { address: CHECKSUMMED, symbol: "USDT", sdnUid: 45314 },
      { address: CHECKSUMMED.toLowerCase(), symbol: "ETH", sdnUid: 45314 },
      { address: CHECKSUMMED, symbol: "ETH", sdnUid: 3 },
    ]);
    const rows = await t.owner<{ symbols: string[]; sdn_uids: number[] }[]>`select symbols, sdn_uids from sanctioned_addresses where address = ${CHECKSUMMED.toLowerCase()}`;
    expect(rows).toEqual([{ symbols: ["ETH", "USDT"], sdn_uids: [3, 45314] }]);
  });

  it("the guards read the state inside the replacing transaction", async () => {
    // A slow source: both passes read the empty state and fetch the same list before either writes.
    let arrived = 0;
    let release: () => void = () => {};
    const both = new Promise<void>((r) => (release = r));
    const slow: SanctionsListSource = {
      manifest: source.manifest,
      fetchList: async (i) => {
        const r = await source.fetchList(i);
        if (++arrived === 2) release();
        await both;
        return r;
      },
    };
    const [a, b] = await Promise.all([refreshSanctionsList(deps({ source: slow })), refreshSanctionsList(deps({ source: slow }))]);
    expect([a, b]).toEqual([true, true]);
    expect(await stored()).toHaveLength(1000);
    // One pass loaded it; the other found that version already stored and only marked it checked.
    expect(events("sanctions.loaded")).toHaveLength(1);
    expect(logs.filter((l) => l.level === "error")).toEqual([]);
  });

  it("a list published before the stored one never replaces it", async () => {
    // Two passes: the newer list's pass commits first, the older one's download finishes after it.
    const newer: SanctionsListSource = { manifest: source.manifest, fetchList: async () => ({ kind: "ok", value: { changed: true, version: version("12/08/2026"), entries: evm(1000) } }) };
    let release: () => void = () => {};
    const slowDone = new Promise<void>((r) => (release = r));
    let fetched: () => void = () => {};
    const slowFetched = new Promise<void>((r) => (fetched = r));
    const older: SanctionsListSource = {
      manifest: source.manifest,
      fetchList: async () => {
        fetched();
        await slowDone;
        return { kind: "ok", value: { changed: true, version: version("11/30/2026"), entries: evm(1000, 5000) } };
      },
    };
    const slow = refreshSanctionsList(deps({ source: older }));
    await slowFetched;
    expect(await refreshSanctionsList(deps({ source: newer }))).toBe(true);
    const loaded = await stored();
    // Still inside the skip window (loaded under an hour ago); checked a while back, to see the skip confirm it.
    await t.owner`update sanctions_list_state set loaded_at = now() - interval '30 minutes', checked_at = now() - interval '20 minutes'`;
    release();
    expect(await slow).toBe(true);
    expect(await stored()).toEqual(loaded);
    expect((await state())?.version.publishDate).toBe("12/08/2026");
    // The newer list was confirmed by the skipped pass.
    expect((await state())?.ageMs).toBeLessThan(60_000);
    expect(events("sanctions.loaded")).toHaveLength(1);
    expect(events("sanctions.older_list_skipped").map((l) => l.fields)).toEqual([{ publishDate: "11/30/2026", storedPublishDate: "12/08/2026" }]);
    expect(captured).toEqual([]);

    // A date that is missing or not a date skips the check: the list is judged as any other.
    for (const publishDate of [null, "2026-11-30", "13/45/2026"]) {
      await source.setList(evm(1000, 9000), { lastModified: `x${publishDate}`, digest: null, publishDate });
      expect(await refreshSanctionsList(deps()), String(publishDate)).toBe(true);
      expect((await state())?.version.publishDate).toBe(publishDate);
      await source.setList(evm(1000), version("12/08/2026"));
      expect(await refreshSanctionsList(deps())).toBe(true);
    }
    expect(events("sanctions.older_list_skipped")).toHaveLength(1);
  });

  it("a stored list dated far ahead does not block newer lists once it is an hour old", async () => {
    // A wrong Publish_Date (a typo far in the future), loaded two hours ago.
    await seed(evm(1000));
    await t.owner`update sanctions_list_state set publish_date = '12/08/2062', loaded_at = now() - interval '2 hours', checked_at = now() - interval '2 hours'`;
    await source.setList(evm(1000, 7000), version("12/09/2026"));
    expect(await refreshSanctionsList(deps())).toBe(true);
    expect((await state())?.version.publishDate).toBe("12/09/2026");
    expect(await stored()).toContain(`0x${(7000).toString(16).padStart(40, "0")}`);
    expect(events("sanctions.older_list_skipped")).toEqual([]);
    expect(events("sanctions.loaded")).toHaveLength(2);
  });

  it("a pass that cannot get the refresh lock in time writes nothing and reports nothing", async () => {
    expect(SANCTIONS_LOCK_WAIT_MS).toBe(30_000);
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    let holds: () => void = () => {};
    const holding = new Promise<void>((r) => (holds = r));
    const holder = t.owner.begin(async (q) => {
      await q`select pg_advisory_xact_lock(7401033::bigint)`;
      holds();
      await held;
    });
    await holding;
    try {
      expect(await refreshSanctionsList(deps({ lockWaitMs: 200 }))).toBe(false);
    } finally {
      release();
      await holder;
    }
    expect(await state()).toBeNull();
    expect(events("sanctions.lock_busy")).toEqual([{ level: "warn", event: "sanctions.lock_busy", fields: undefined }]);
    expect(captured).toEqual([]);
    // The next pass gets it.
    expect(await refreshSanctionsList(deps({ lockWaitMs: 200 }))).toBe(true);
  });

  it("counts ids it could not read and 0x addresses outside the EVM family, and still loads", async () => {
    const odd = [
      { address: "0xdeadbeef", symbol: "ETH", sdnUid: 1 },
      { address: "0x12345", symbol: "BSC", sdnUid: 2 },
    ];
    const v1 = version("12/07/2026");
    const withSkips = (v: SanctionsListVersion): SanctionsListSource => ({
      manifest: source.manifest,
      fetchList: async () => ({ kind: "ok", value: { changed: true, version: v, entries: [...evm(1000), ...odd], unrecognisedIds: 3 } }),
    });
    expect(await refreshSanctionsList(deps({ source: withSkips(v1) }))).toBe(true);
    expect(await stored()).toContain("0xdeadbeef");
    expect(events("sanctions.loaded").at(-1)?.fields).toEqual({ count: 1002, evm: 1000, publishDate: "12/07/2026", unrecognisedIds: 3, oddHex: 2 });
    expect(captured).toEqual([{ err: new Error("sanctions list has unrecognised entries"), context: { unrecognisedIds: 3, oddHex: 2 } }]);
    // The same publish date downloaded again (no validators): loaded, not reported again.
    expect(await refreshSanctionsList(deps({ source: withSkips({ ...v1, lastModified: null }) }))).toBe(true);
    expect(events("sanctions.loaded")).toHaveLength(2);
    expect(captured).toHaveLength(1);
    // A new publish date with the same oddities is reported once more.
    expect(await refreshSanctionsList(deps({ source: withSkips(version("12/09/2026")) }))).toBe(true);
    expect(captured).toHaveLength(2);
    // A clean list reports nothing; a refused one carries the counts in its log line.
    expect(await refreshSanctionsList(deps({ source: { manifest: source.manifest, fetchList: async () => ({ kind: "ok", value: { changed: true, version: version("12/10/2026"), entries: evm(1000) } }) } }))).toBe(true);
    expect(captured).toHaveLength(2);
    const refusing: SanctionsListSource = { manifest: source.manifest, fetchList: async () => ({ kind: "ok", value: { changed: true, version: version("12/11/2026"), entries: [...evm(10), ...odd], unrecognisedIds: 1 } }) };
    expect(await refreshSanctionsList(deps({ source: refusing }))).toBe(false);
    expect(events("sanctions.list_refused").at(-1)?.fields).toEqual({ count: 12, previous: 1000, evm: 10, previousEvm: 1000, unrecognisedIds: 1, oddHex: 2 });
    expect(captured.at(-1)?.context).toEqual({ count: 12, previous: 1000, evm: 10, previousEvm: 1000 });
  });

  it("the refresh writes no worker time", async () => {
    const yearAhead = new FixedClock(new Date(Date.now() + 365 * 86_400_000));
    // Even handed a clock, the refresh never uses it: both times are the database's.
    expect(await refreshSanctionsList({ ...deps(), clock: yearAhead } as never)).toBe(true);
    const [s] = await t.owner<{ loaded: boolean; checked: boolean }[]>`
      select abs(extract(epoch from now() - loaded_at)) < 60 as loaded, abs(extract(epoch from now() - checked_at)) < 60 as checked from sanctions_list_state`;
    expect(s).toEqual({ loaded: true, checked: true });
    expect(await refreshSanctionsList({ ...deps(), clock: yearAhead } as never)).toBe(true);
    const [again] = await t.owner<{ checked: boolean }[]>`select abs(extract(epoch from now() - checked_at)) < 60 as checked from sanctions_list_state`;
    expect(again?.checked).toBe(true);
  });

  it("an aborted pass returns false and writes nothing", async () => {
    expect(await refreshSanctionsList(deps(), AbortSignal.abort())).toBe(false);
    // A signal that aborts while the list is downloading: the answer is dropped, not written.
    const ac = new AbortController();
    const aborting: SanctionsListSource = {
      manifest: source.manifest,
      fetchList: async (i) => {
        const r = await source.fetchList(i);
        ac.abort();
        return r;
      },
    };
    expect(await refreshSanctionsList(deps({ source: aborting }), ac.signal)).toBe(false);
    expect(await stored()).toEqual([]);
    expect(await state()).toBeNull();
    expect(logs.filter((l) => l.level !== "info")).toEqual([]);
    expect(captured).toEqual([]);
  });
});
