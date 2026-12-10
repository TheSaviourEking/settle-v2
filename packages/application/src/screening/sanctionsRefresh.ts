import { sameSanctionsListVersion, type ErrorReporter, type Logger, type SanctionsEntry, type SanctionsListSource, type SanctionsListState, type UnitOfWork } from "@settle/ports";

const EVM_ANY = /^(0x)?[0-9a-f]{40}$/i;
const EVM_STORED = /^0x[0-9a-f]{40}$/;

/**
 * A listed address in its stored form (R8): trimmed; any 40-hex-digit EVM address, with or without `0x`, becomes `0x`
 * plus the digits lowercased; any other string starting `0x`/`0X` is lowercased; everything else (Tron, Solana,
 * Bitcoin...) is kept exactly as listed, because its case is part of the address.
 */
export function normalizeSanctionedAddress(raw: string): string {
  const s = raw.trim();
  if (EVM_ANY.test(s)) return `0x${s.slice(-40).toLowerCase()}`;
  if (/^0x/i.test(s)) return s.toLowerCase();
  return s;
}

/** `evm` when a stored address is `0x` plus 40 lowercase hex digits; the per-family guard counts these. */
export function addressFamily(stored: string): "evm" | "other" {
  return EVM_STORED.test(stored) ? "evm" : "other";
}

type Row = { address: string; symbols: string[]; sdnUids: number[] };

/**
 * Normalises, then merges by stored address: one row per address with its symbols and uids unique and sorted.
 * `oddHex` counts stored addresses that start `0x` but are not in the `evm` family (stored all the same).
 */
function merge(entries: SanctionsEntry[]): { rows: Row[]; count: number; evm: number; oddHex: number } {
  const byAddress = new Map<string, { symbols: Set<string>; uids: Set<number> }>();
  for (const e of entries) {
    const address = normalizeSanctionedAddress(e.address);
    // An address is never dropped for its symbol: one with none is stored under UNKNOWN.
    const symbol = e.symbol.trim() || "UNKNOWN";
    if (!address) continue;
    let m = byAddress.get(address);
    if (!m) byAddress.set(address, (m = { symbols: new Set(), uids: new Set() }));
    m.symbols.add(symbol);
    m.uids.add(e.sdnUid);
  }
  const rows = [...byAddress]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([address, m]) => ({ address, symbols: [...m.symbols].sort(), sdnUids: [...m.uids].sort((a, b) => a - b) }));
  const evm = rows.filter((r) => addressFamily(r.address) === "evm").length;
  const hex = rows.filter((r) => r.address.startsWith("0x")).length;
  return { rows, count: rows.length, evm, oddHex: hex - evm };
}

/** At most `pct` percent fewer than `previous` (rounded down). */
const floorAfterDrop = (previous: number, pct: number): number => Math.floor((previous * (100 - pct)) / 100);

type Refusal = { count: number; previous: number; evm: number; previousEvm: number };

/**
 * The guards (R8), against the state the list would replace. Null when the list may replace it. A list with no EVM
 * address is never accepted, a first load included: the published list always has some.
 */
function refusal(list: { count: number; evm: number }, current: SanctionsListState | null, risk: { sanctionsMinAddresses: number; sanctionsMaxDropPct: number }): Refusal | null {
  const previous = current?.addressCount ?? 0;
  const previousEvm = current?.evmCount ?? 0;
  const pct = risk.sanctionsMaxDropPct;
  const total = list.count < risk.sanctionsMinAddresses || list.count < floorAfterDrop(previous, pct);
  const family = list.evm === 0 || list.evm < floorAfterDrop(previousEvm, pct);
  return total || family ? { count: list.count, previous, evm: list.evm, previousEvm } : null;
}

const errorName = (e: unknown): string => (e instanceof Error ? e.name : "Error");

/**
 * An older download is skipped only while the stored list was loaded less than this long ago (database clock): the
 * race it guards against (a slow pass behind a newer one) is that short. Past it, a stored list with a wrong
 * far-future publish date can never keep newer lists out.
 */
export const SANCTIONS_OLDER_SKIP_WINDOW_MS = 3_600_000;

/** How long a pass waits for another pass's refresh lock before giving up until the next pass. */
export const SANCTIONS_LOCK_WAIT_MS = 30_000;

/** A `MM/DD/YYYY` publish date as a sortable day number, or null when absent or not a real date. */
function publishDay(date: string | null): number | null {
  const m = date ? /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(date.trim()) : null;
  if (!m) return null;
  const [month, day, year] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
  return year * 10_000 + month * 100 + day;
}

/** Whether `downloaded` was published before `stored`; false when either date is missing or unparseable. */
function olderThan(downloaded: string | null, stored: string | null): boolean {
  const a = publishDay(downloaded);
  const b = publishDay(stored);
  return a !== null && b !== null && a < b;
}

/**
 * One pass of the sanctions list refresh (the worker runs it hourly). Returns whether the pass was clean: the stored
 * list is now the source's current one. It takes no clock: every time it writes is the database's (R7).
 *  1. Reads the stored version in its own short read, then asks the source for anything newer, outside any
 *     transaction. A failed fetch keeps the stored list and returns false (`sanctions.fetch_unavailable`).
 *  2. Normalises and merges the entries by address.
 *  3. One transaction for every write: the refresh lock (waiting at most `lockWaitMs`, 30 s; a pass that cannot get
 *     it writes nothing and returns false, `sanctions.lock_busy`), then the state read again, so two workers never
 *     replace at once and the guards judge the list they would replace. The same version → `markChecked`. A list
 *     published before a stored one loaded within the last hour (a slow pass behind a newer one) is not stored:
 *     `markChecked`, `sanctions.older_list_skipped`. Past that hour it goes through the guards like any other. A list refused by the guards (`risk_settings.sanctionsMinAddresses`,
 *     `sanctionsMaxDropPct`, in total and for the EVM family; no EVM address at all) keeps the stored one, is
 *     reported, and returns false. Otherwise the whole list is replaced.
 *  4. Ids the source could not read (`unrecognisedIds`) and `0x` addresses outside the EVM family (`oddHex`) are
 *     counted in the log lines, and reported once per publish date when a list with any is loaded.
 * An aborted `signal` (the worker stopping) returns false and writes nothing.
 */
export async function refreshSanctionsList(
  deps: { uow: UnitOfWork; log: Logger; reporter: ErrorReporter; source: SanctionsListSource; lockWaitMs?: number },
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const before = await deps.uow.run((r) => r.sanctions.state());
  if (signal?.aborted) return false;

  let got: Awaited<ReturnType<SanctionsListSource["fetchList"]>>;
  try {
    got = await deps.source.fetchList({ since: before?.version ?? null, ...(signal ? { signal } : {}) });
  } catch (e) {
    if (signal?.aborted) return false;
    deps.log.warn("sanctions.fetch_unavailable", { outcome: "error", errorName: errorName(e) });
    return false;
  }
  if (signal?.aborted) return false;
  if (got.kind !== "ok") {
    deps.log.warn("sanctions.fetch_unavailable", got.kind === "unknown" ? { outcome: "unknown", evidence: got.evidence } : { outcome: "rejected", code: got.code });
    return false;
  }
  const answer = got.value;
  const list = answer.changed ? merge(answer.entries) : null;
  const skipped = { unrecognisedIds: answer.changed ? (answer.unrecognisedIds ?? 0) : 0, oddHex: list?.oddHex ?? 0 };

  type Result =
    | { kind: "checked" | "empty" | "busy" }
    | { kind: "loaded"; previousPublishDate: string | null | undefined }
    | { kind: "older"; storedPublishDate: string | null }
    | { kind: "refused"; refused: Refusal };
  const result = await deps.uow.run(async (r): Promise<Result> => {
    if (!(await r.sanctions.lockForRefresh(deps.lockWaitMs ?? SANCTIONS_LOCK_WAIT_MS))) return { kind: "busy" };
    const current = await r.sanctions.state();
    if (!list || sameSanctionsListVersion(answer.version, current?.version ?? null)) {
      // Nothing newer: the stored list is confirmed as current. With nothing stored, there is nothing to confirm.
      if (!current) return { kind: "empty" };
      await r.sanctions.markChecked();
      return { kind: "checked" };
    }
    if (current && current.loadedAgeMs < SANCTIONS_OLDER_SKIP_WINDOW_MS && olderThan(answer.version.publishDate, current.version.publishDate)) {
      // Another pass stored a newer list while this one downloaded: the newer one stays, and was just confirmed.
      await r.sanctions.markChecked();
      return { kind: "older", storedPublishDate: current.version.publishDate };
    }
    const risk = (await r.config.effective("risk_settings", new Date())).value;
    const refused = refusal(list, current, risk);
    if (refused) return { kind: "refused", refused };
    await r.sanctions.replaceList(list.rows, answer.version, { address: list.count, evm: list.evm });
    return { kind: "loaded", previousPublishDate: current?.version.publishDate };
  });

  switch (result.kind) {
    case "loaded":
      deps.log.info("sanctions.loaded", { count: list?.count, evm: list?.evm, publishDate: answer.version.publishDate, ...skipped });
      // Once per publish date: a source that sends no validators is downloaded and loaded again every pass.
      if ((skipped.unrecognisedIds > 0 || skipped.oddHex > 0) && result.previousPublishDate !== answer.version.publishDate) {
        deps.reporter.capture(new Error("sanctions list has unrecognised entries"), { ...skipped });
      }
      return true;
    case "checked":
      return true;
    case "older":
      deps.log.warn("sanctions.older_list_skipped", { publishDate: answer.version.publishDate, storedPublishDate: result.storedPublishDate });
      return true;
    case "busy":
      deps.log.warn("sanctions.lock_busy");
      return false;
    case "empty":
      deps.log.warn("sanctions.fetch_unavailable", { outcome: "unchanged_but_empty" });
      return false;
    case "refused":
      deps.log.error("sanctions.list_refused", { ...result.refused, ...skipped });
      deps.reporter.capture(new Error("sanctions list refused"), { ...result.refused });
      return false;
  }
}
