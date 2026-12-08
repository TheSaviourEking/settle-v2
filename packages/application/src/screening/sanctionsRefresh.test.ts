import { createFakeSanctionsSource, FixedClock, memoryStore, type FakeSanctionsSource } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { ErrorReporter, Logger, SanctionsEntry, SanctionsListSource, SanctionsListVersion } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { createSanctionsListScreening } from "./sanctionsList.js";
import { addressFamily, normalizeSanctionedAddress, refreshSanctionsList } from "./sanctionsRefresh.js";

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
const reporter: ErrorReporter = { capture: (err, context) => void captured.push({ err, context }) };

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

const deps = (over: { source?: SanctionsListSource } = {}) => ({ uow: t.uow, log, reporter, source: over.source ?? source });
const evm = (n: number, from = 1): SanctionsEntry[] => Array.from({ length: n }, (_, i) => ({ address: `0x${(from + i).toString(16).padStart(40, "0")}`, symbol: "ETH", sdnUid: from + i }));
const tron = (n: number, from = 1): SanctionsEntry[] => Array.from({ length: n }, (_, i) => ({ address: `T${String(from + i).padStart(33, "x")}`, symbol: "TRX", sdnUid: 100_000 + from + i }));
let versionSeq = 0;
const version = (): SanctionsListVersion => ({ lastModified: `v${++versionSeq}`, digest: null, publishDate: "12/08/2026" });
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
    expect(events("sanctions.loaded")).toEqual([{ level: "info", event: "sanctions.loaded", fields: { count: 1000, evm: 1000, publishDate: "12/07/2026" } }]);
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
    expect(events("sanctions.list_refused").map((l) => l.fields)).toEqual([{ count: 999, previous: 1000, evm: 999, previousEvm: 1000 }]);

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

  it("a drop over sanctionsMaxDropPct is refused", async () => {
    await seed(evm(2000));
    await source.setList(evm(1599), version());
    expect(await refreshSanctionsList(deps())).toBe(false);
    expect(await stored()).toHaveLength(2000);
    await source.setList(evm(1600), version());
    expect(await refreshSanctionsList(deps())).toBe(true);
    expect(await stored()).toHaveLength(1600);
  });

  it("raising sanctionsMaxDropPct lets a large drop through", async () => {
    await seed(evm(2000));
    await source.setList(evm(1200), version());
    expect(await refreshSanctionsList(deps())).toBe(false);
    await risk({ sanctionsMaxDropPct: 50 });
    expect(await refreshSanctionsList(deps())).toBe(true);
    expect(await stored()).toHaveLength(1200);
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
