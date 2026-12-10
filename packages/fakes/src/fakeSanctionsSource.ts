import { ok, unknown } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import { sameSanctionsListVersion, type SanctionsEntry, type SanctionsListSource, type SanctionsListVersion } from "@settle/ports";
import { storeFor, type FakeStore } from "./store.js";

export const FAKE_SANCTIONS_SOURCE_NS = "sanctions-source";
export const FAKE_SANCTIONS_VERSION: SanctionsListVersion = { lastModified: "fake-1", digest: null, publishDate: "12/07/2026" };

export type FakeSanctionsSource = SanctionsListSource & {
  /** Test hook: from now on `fetchList` answers this list under this version. */
  setList(entries: SanctionsEntry[], version: SanctionsListVersion): Promise<void>;
  /** Test hook: the next `fetchList` answers `unknown`, or throws. */
  failNext(how: "unknown" | "throw"): Promise<void>;
  /** Test hook: back to the default list, with no failure pending. */
  reset(): Promise<void>;
};

/** The default list: 1,000 EVM addresses (the refresh's floor), `0x` + (i + 1) in 40 hex digits, symbol ETH. */
function defaultEntries(): SanctionsEntry[] {
  return Array.from({ length: 1000 }, (_, i) => ({ address: `0x${(i + 1).toString(16).padStart(40, "0")}`, symbol: "ETH", sdnUid: i + 1 }));
}

type Stored = { entries: SanctionsEntry[]; version: SanctionsListVersion } | null;

/**
 * The published sanctions list, from the fake store (shared by every handle on it). A `since` equal to the list's
 * version (`sameSanctionsListVersion`) is `changed: false`. A signal that is already aborted is `unknown` (R11).
 */
export function createFakeSanctionsSource(opts: { db?: Db; store?: FakeStore } = {}): FakeSanctionsSource {
  const store = opts.store ?? storeFor(opts.db);
  return {
    manifest: { provider: "fake" },
    async fetchList({ since, signal }) {
      if (signal?.aborted) return unknown("fake sanctions source: aborted");
      const fail = await store.get<"unknown" | "throw" | null>(FAKE_SANCTIONS_SOURCE_NS, "fail");
      if (fail) {
        await store.put(FAKE_SANCTIONS_SOURCE_NS, "fail", null);
        if (fail === "throw") throw new Error("fake sanctions source: thrown");
        return unknown("fake sanctions source: unknown");
      }
      const list = (await store.get<Stored>(FAKE_SANCTIONS_SOURCE_NS, "list")) ?? { entries: defaultEntries(), version: FAKE_SANCTIONS_VERSION };
      if (sameSanctionsListVersion(list.version, since)) return ok({ changed: false as const, version: list.version });
      return ok({ changed: true as const, version: list.version, entries: list.entries });
    },
    async setList(entries, version) {
      await store.put(FAKE_SANCTIONS_SOURCE_NS, "list", { entries, version });
    },
    async failNext(how) {
      await store.put(FAKE_SANCTIONS_SOURCE_NS, "fail", how);
    },
    async reset() {
      await store.put(FAKE_SANCTIONS_SOURCE_NS, "list", null);
      await store.put(FAKE_SANCTIONS_SOURCE_NS, "fail", null);
    },
  };
}
