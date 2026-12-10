import { normalizeAddress, ok, unknown, type Chain } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import type { ScreeningProvider } from "@settle/ports";
import { storeFor, type FakeStore } from "./store.js";

export const FAKE_SCREENING_NS = "screening-blocked";
export const FAKE_SCREENING_PEOPLE_NS = "screening-people";

export type FakeScreening = ScreeningProvider & {
  /** Test hook: from now on `screenAddress` answers blocked for this address. */
  block(address: string, chain?: Chain): Promise<void>;
  /** Test hook: undoes `block` (the store keeps every entry, so it is set to not blocked). */
  unblock(address: string, chain?: Chain): Promise<void>;
  /** Test hook: from now on `screenPerson` answers `result` for anyone with this last name (any case). */
  flagPerson(lastName: string, result: "review" | "blocked"): Promise<void>;
  /** Test hook: undoes `flagPerson` (the store keeps every entry, so it is set to clear). */
  unflagPerson(lastName: string): Promise<void>;
  /** Test hook: the next `screenPerson` for this last name sees a result this system does not recognise (answers unknown). */
  setUnrecognisedPersonResult(lastName: string): Promise<void>;
  /** Test hook: the next `screenAddress` for this address sees a result this system does not recognise (answers unknown). */
  setUnrecognisedAddressResult(address: string, chain?: Chain): Promise<void>;
};

const UNRECOGNISED = "mystery_state";
const surnameKey = (lastName: string): string => lastName.trim().toLowerCase();
const keyOf = (chain: Chain, address: string): string => `${chain}:${normalizeAddress(chain, address)}`;

/** Clear unless the address or the person's last name is in the fake store's lists (shared by the api and the worker). */
export function createFakeScreening(opts: { db?: Db; store?: FakeStore } = {}): FakeScreening {
  const store = opts.store ?? storeFor(opts.db);
  return {
    manifest: { provider: "fake", chains: ["base"] },
    async screenAddress({ chain, address }) {
      const blocked = await store.get<boolean | string>(FAKE_SCREENING_NS, keyOf(chain, address));
      if (typeof blocked === "string") return unknown("fake screening: unrecognised result");
      return ok({ result: blocked ? ("blocked" as const) : ("clear" as const) });
    },
    async screenPerson({ name }) {
      const flagged = await store.get<"clear" | "review" | "blocked" | typeof UNRECOGNISED>(FAKE_SCREENING_PEOPLE_NS, surnameKey(name.last));
      if (flagged === UNRECOGNISED) return unknown("fake screening: unrecognised result");
      return ok({ result: flagged ?? ("clear" as const) });
    },
    async block(address, chain = "base") {
      await store.put(FAKE_SCREENING_NS, keyOf(chain, address), true);
    },
    async unblock(address, chain = "base") {
      await store.put(FAKE_SCREENING_NS, keyOf(chain, address), false);
    },
    async flagPerson(lastName, result) {
      await store.put(FAKE_SCREENING_PEOPLE_NS, surnameKey(lastName), result);
    },
    async unflagPerson(lastName) {
      await store.put(FAKE_SCREENING_PEOPLE_NS, surnameKey(lastName), "clear");
    },
    async setUnrecognisedPersonResult(lastName) {
      await store.put(FAKE_SCREENING_PEOPLE_NS, surnameKey(lastName), UNRECOGNISED);
    },
    async setUnrecognisedAddressResult(address, chain = "base") {
      await store.put(FAKE_SCREENING_NS, keyOf(chain, address), UNRECOGNISED);
    },
  };
}
