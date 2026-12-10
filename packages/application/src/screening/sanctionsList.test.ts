import { createFakeScreening, memoryStore } from "@settle/fakes";
import { screenAddressConformance } from "@settle/fakes/conformance";
import { sanctionsFixture, useTestDb } from "@settle/persistence/testing";
import type { Logger, UnitOfWork } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { createSanctionsListScreening, joinScreening, SANCTIONS_CLOCK_SKEW_MS, SANCTIONS_LIST_EMPTY, SANCTIONS_LIST_STALE, SANCTIONS_MAX_AGE_MS } from "./sanctionsList.js";
import { createUnconfiguredScreening } from "./unconfigured.js";

const t = useTestDb();
const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => quiet };

const LISTED_EVM = "0x983a81ca6fb1e441266d2fbcb7d8e530ac2e05a2";
const LISTED_EVM_CHECKSUMMED = "0x983a81ca6FB1e441266D2FbcB7D8E530AC2E05A2";
const SOLANA = "6wjqWWra8ombzaw6VHrG5xpQ972jCYF6bbHiFCbWmr4U";
const VERSION = { lastModified: "Mon, 07 Dec 2026 15:02:11 GMT", digest: null, publishDate: "12/07/2026" };

/** The stored list: the shared 1,000-row fixture plus one listed EVM and one listed Solana address. */
async function seedList(): Promise<void> {
  const rows = [...sanctionsFixture(), { address: LISTED_EVM, symbols: ["ETH", "USDT"], sdnUids: [45314] }, { address: SOLANA, symbols: ["SOL"], sdnUids: [58287] }];
  await t.uow.run((r) => r.sanctions.replaceList(rows, VERSION, { address: rows.length, evm: rows.length - 1 }));
}

const screening = () => createSanctionsListScreening({ uow: t.uow, log: quiet });

describe("createSanctionsListScreening", () => {
  beforeEach(seedList);

  it("names the list and every chain", () => {
    expect(screening().manifest).toEqual({ provider: "sanctions-list", chains: ["base", "ethereum", "bsc", "solana"] });
    expect(SANCTIONS_MAX_AGE_MS).toBe(48 * 3_600_000);
  });

  it("a listed EVM address is blocked whatever its case", async () => {
    for (const address of [LISTED_EVM, LISTED_EVM_CHECKSUMMED, LISTED_EVM.toUpperCase().replace("0X", "0x")]) {
      expect(await screening().screenAddress({ chain: "base", address }), address).toEqual({ kind: "ok", value: { result: "blocked" } });
    }
  });

  it("a listed EVM address is blocked on base, ethereum and bsc", async () => {
    for (const chain of ["base", "ethereum", "bsc"] as const) {
      expect(await screening().screenAddress({ chain, address: LISTED_EVM_CHECKSUMMED }), chain).toEqual({ kind: "ok", value: { result: "blocked" } });
    }
  });

  it("a listed Solana address is blocked only in its exact case", async () => {
    expect(await screening().screenAddress({ chain: "solana", address: SOLANA })).toEqual({ kind: "ok", value: { result: "blocked" } });
    expect(await screening().screenAddress({ chain: "solana", address: SOLANA.toLowerCase() })).toEqual({ kind: "ok", value: { result: "clear" } });
  });

  it("an address not on the list is clear", async () => {
    expect(await screening().screenAddress({ chain: "base", address: `0x${"7".repeat(40)}` })).toEqual({ kind: "ok", value: { result: "clear" } });
  });

  it("an empty list is unknown", async () => {
    await t.owner`delete from sanctioned_addresses`;
    await t.owner`delete from sanctions_list_state`;
    expect(await screening().screenAddress({ chain: "base", address: LISTED_EVM })).toEqual({ kind: "unknown", evidence: SANCTIONS_LIST_EMPTY });
    expect(SANCTIONS_LIST_EMPTY).toBe("sanctions list empty");
  });

  it("a list last checked 48 hours and one minute ago is unknown", async () => {
    await t.owner`update sanctions_list_state set loaded_at = now() - interval '49 hours', checked_at = now() - interval '48 hours 1 minute'`;
    for (const address of [LISTED_EVM, `0x${"7".repeat(40)}`]) {
      expect(await screening().screenAddress({ chain: "base", address })).toEqual({ kind: "unknown", evidence: SANCTIONS_LIST_STALE });
    }
    expect(SANCTIONS_LIST_STALE).toBe("sanctions list stale");
  });

  it("a list checked 47 hours ago still answers", async () => {
    await t.owner`update sanctions_list_state set loaded_at = now() - interval '47 hours', checked_at = now() - interval '47 hours'`;
    expect(await screening().screenAddress({ chain: "base", address: LISTED_EVM })).toEqual({ kind: "ok", value: { result: "blocked" } });
    expect(await screening().screenAddress({ chain: "base", address: `0x${"7".repeat(40)}` })).toEqual({ kind: "ok", value: { result: "clear" } });
  });

  it("a list checked in the future, or of no readable age, is stale", async () => {
    expect(SANCTIONS_CLOCK_SKEW_MS).toBe(5 * 60_000);
    await t.owner`update sanctions_list_state set loaded_at = now() + interval '1 day', checked_at = now() + interval '1 day'`;
    expect(await screening().screenAddress({ chain: "base", address: `0x${"7".repeat(40)}` })).toEqual({ kind: "unknown", evidence: SANCTIONS_LIST_STALE });
    // A few minutes ahead (a database clock that stepped back) still answers.
    await t.owner`update sanctions_list_state set loaded_at = now() + interval '4 minutes', checked_at = now() + interval '4 minutes'`;
    expect(await screening().screenAddress({ chain: "base", address: LISTED_EVM })).toEqual({ kind: "ok", value: { result: "blocked" } });
    // An age that is not a number never passes.
    const nanAge: UnitOfWork = {
      run: (fn) =>
        t.uow.run((r) => {
          const state = async () => {
            const real = await r.sanctions.state();
            if (!real) throw new Error("no list seeded");
            return { ...real, ageMs: Number.NaN };
          };
          return fn({ ...r, sanctions: { ...r.sanctions, state } });
        }),
    };
    expect(await createSanctionsListScreening({ uow: nanAge, log: quiet }).screenAddress({ chain: "base", address: `0x${"7".repeat(40)}` })).toEqual({ kind: "unknown", evidence: SANCTIONS_LIST_STALE });
  });

  it("a database error is unknown", async () => {
    const broken: UnitOfWork = { run: () => Promise.reject(new Error("connection refused")) };
    const r = await createSanctionsListScreening({ uow: broken, log: quiet }).screenAddress({ chain: "base", address: LISTED_EVM });
    expect(r.kind).toBe("unknown");
  });
});

describe("the sanctions list adapter", () => {
  beforeEach(seedList);
  screenAddressConformance(() => createSanctionsListScreening({ uow: t.uow, log: quiet }), "sanctions list (seeded)");
});

describe("joinScreening", () => {
  beforeEach(seedList);

  it("joinScreening takes screenPerson from one half and screenAddress from the other", async () => {
    const people = createFakeScreening({ store: memoryStore() });
    await people.flagPerson("Okafor", "review");
    // The person half's own address answer is never used: the fake would say clear.
    const joined = joinScreening(people, screening());
    expect(joined.manifest).toEqual(screening().manifest);
    expect(await joined.screenAddress({ chain: "base", address: LISTED_EVM })).toEqual({ kind: "ok", value: { result: "blocked" } });
    expect(await joined.screenPerson({ name: { first: "Ada", middle: null, last: "Okafor" }, dob: null, country: "NG" })).toEqual({ kind: "ok", value: { result: "review" } });
    // The real-mode join: no person vendor yet, so person screening stays unknown.
    const real = joinScreening(createUnconfiguredScreening(), screening());
    expect((await real.screenPerson({ name: { first: "Ada", middle: null, last: "B" }, dob: null, country: "NG" })).kind).toBe("unknown");
    expect(await real.screenAddress({ chain: "base", address: `0x${"7".repeat(40)}` })).toEqual({ kind: "ok", value: { result: "clear" } });
  });
});
