import { normalizeAddress, usd, type Usd } from "@settle/contracts";
import { secretHandoff } from "@settle/ports";
import { migrateFakes } from "@settle/persistence/fake-schema";
import { useTestDb } from "@settle/persistence/testing";
import { privateKeyToAccount } from "viem/accounts";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  FixedClock,
  SeqIds,
  createFakeBanks,
  createFakeChain,
  createFakeNotifier,
  createFakeOfframp,
  createFakeVault,
  createFakeWallet,
  createFakeWatcher,
  createFakeScreening,
  createFakeKyc,
  FAKE_FEE_SINK,
  FAKE_NETWORK_FEE,
  memoryStore,
  createFakeFlagOverlay,
  createFakeSanctionsSource,
  createFakePasskeys,
  fakePasskey,
  type FakeChain,
} from "./index.js";
import {
  describeAddressWatcherConformance,
  describeBankDirectoryConformance,
  describeChainObserverConformance,
  describeOfframpConformance,
  describeWalletProviderConformance,
  kycConformance,
  passkeysConformance,
  sanctionsSourceConformance,
  screenAddressConformance,
  screenPersonConformance,
} from "./conformance/index.js";

const ctx = useTestDb();
beforeAll(async () => {
  await migrateFakes(ctx.ownerUrl);
});
beforeEach(async () => {
  await ctx.owner`truncate fake.kv`;
});

const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
// The well-known address of private key 1 (the same vector pins @settle/adapter-evm's deriveEvmAddress).
const ONE = "0000000000000000000000000000000000000000000000000000000000000001";
const ONE_ADDRESS = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;

function chainControls(c: () => FakeChain) {
  return {
    emitTransfer: async (t: { to: string; amount: Usd }) => {
      const e = await c().emit(t);
      return { txHash: e.txHash, logIndex: e.logIndex };
    },
    confirm: (txHash: string, n: number) => c().confirm(txHash, n),
    emitUnknownTokenTransfer: async (to: string) => {
      const e = await c().emit({ to, amount: usd(1n), tokenContract: "0x" + "ab".repeat(20) });
      return { txHash: e.txHash, logIndex: e.logIndex };
    },
    emitReverted: () => c().emitReverted(),
    failNextLookup: () => c().failNextLookup(),
    unreadableAddress: async () => `0x${"0".repeat(36)}dead`,
  };
}

describe("SecretHandoff", () => {
  it("is not serialisable", () => {
    const k = secretHandoff("super-secret-key-material");
    expect(JSON.stringify({ k })).not.toContain("super-secret");
    expect(JSON.stringify({ k })).toBe('{"k":"[secret]"}');
    expect(String(k)).toBe("[secret]");
    expect(`${k}`).toBe("[secret]");
    expect(k.reveal()).toBe("super-secret-key-material");
  });
  it("is hidden from util.inspect", async () => {
    const { inspect } = await import("node:util");
    expect(inspect(secretHandoff("super-secret-key-material"))).toBe("[secret]");
  });
});

{
  let watcher = createFakeWatcher();
  describeAddressWatcherConformance("FakeWatcher", () => (watcher = createFakeWatcher()), {
    watched: (chain) => watcher.watched(chain),
  });
}

// Passkeys are local crypto: the fake is for unit tests only and keeps no state, so it runs once.
passkeysConformance(() => createFakePasskeys(), "FakePasskeys", {
  registration: () => ({ response: fakePasskey("cred-1"), challenge: "any", origin: "https://admin.settle.test", rpId: "admin.settle.test" }),
  assertion: () => ({ response: fakePasskey("cred-1", { counter: 3 }), challenge: "any", origin: "https://admin.settle.test", rpId: "admin.settle.test", signCount: 3 }),
  assertionWithoutUv: () => ({ response: fakePasskey("cred-1", { counter: 4, uv: false }), challenge: "any", origin: "https://admin.settle.test", rpId: "admin.settle.test" }),
});

for (const mode of ["memory", "postgres"] as const) {
  describe(`fakes (${mode})`, () => {
    const opts = () => (mode === "postgres" ? { db: ctx.db } : {});
    let chain: FakeChain;
    beforeEach(() => {
      chain = createFakeChain(opts());
    });

    describeChainObserverConformance(`FakeChain ${mode}`, () => chain, chainControls(() => chain));
    describeBankDirectoryConformance(`FakeBanks ${mode}`, () => createFakeBanks(), {
      knownAccount: () => ({ bankCode: "058", accountNumber: "0123456789", accountName: "ADA OKONKWO" }),
      unresolvableAccount: () => ({ bankCode: "058", accountNumber: "1111111111" }),
      unknownAccount: () => ({ bankCode: "058", accountNumber: "0000000000" }),
    });
    describeWalletProviderConformance(`FakeWallet ${mode}`, () => createFakeWallet(opts()));
    {
      // One store per test (memory), or the truncated fake.kv (postgres): nothing set here outlives the test.
      let kyc: ReturnType<typeof createFakeKyc>;
      let screening: ReturnType<typeof createFakeScreening>;
      const fresh = () => (mode === "postgres" ? { db: ctx.db } : { store: memoryStore() });
      kycConformance(() => (kyc = createFakeKyc(fresh())), `FakeKyc ${mode}`, {
        seedIdentity: async () => {
          await kyc.setIdentity("bvn", "00000000001", { first: "Ada", middle: null, last: "Okonkwo" });
          return { kind: "bvn", number: "00000000001" };
        },
        setLookupTimeout: async () => ({ kind: "bvn", number: "00000000099" }),
        setUnrecognisedDocumentStatus: (ref) => kyc.setUnrecognisedDocumentStatus(ref),
        setConfirmTimeout: async () => "00000000099",
      });
      screenPersonConformance(() => (screening = createFakeScreening(fresh())), `FakeScreening ${mode}`, {
        setUnrecognisedResult: (last) => screening.setUnrecognisedPersonResult(last),
      });
      screenAddressConformance(() => (screening = createFakeScreening(fresh())), `FakeScreening ${mode}`, {
        setUnrecognisedResult: (address) => screening.setUnrecognisedAddressResult(address),
      });
      let sanctions: ReturnType<typeof createFakeSanctionsSource>;
      sanctionsSourceConformance(() => (sanctions = createFakeSanctionsSource(fresh())), `FakeSanctionsSource ${mode}`, {
        failNext: () => sanctions.failNext("unknown"),
      });
    }

    describe("FakeSanctionsSource", () => {
      const fresh = () => (mode === "postgres" ? { db: ctx.db } : { store: memoryStore() });
      const V2 = { lastModified: "fake-2", digest: null, publishDate: "12/08/2026" };

      it("answers 1,000 EVM entries by default, and the same version again is unchanged", async () => {
        const src = createFakeSanctionsSource(fresh());
        const r = await src.fetchList({ since: null });
        if (r.kind !== "ok" || !r.value.changed) throw new Error("expected a changed list");
        expect(r.value.version).toEqual({ lastModified: "fake-1", digest: null, publishDate: "12/07/2026" });
        expect(r.value.entries).toHaveLength(1000);
        expect(r.value.entries[0]).toEqual({ address: `0x${"0".repeat(39)}1`, symbol: "ETH", sdnUid: 1 });
        expect(r.value.entries[999]).toEqual({ address: `0x${(1000).toString(16).padStart(40, "0")}`, symbol: "ETH", sdnUid: 1000 });
        expect(await src.fetchList({ since: r.value.version })).toEqual({ kind: "ok", value: { changed: false, version: r.value.version } });
        // Another version (another instance's list) is a change.
        expect(await src.fetchList({ since: V2 })).toMatchObject({ kind: "ok", value: { changed: true } });
      });

      it("setList, failNext and reset are shared through the store", async () => {
        const opts = fresh();
        const src = createFakeSanctionsSource(opts);
        const other = createFakeSanctionsSource(opts);
        const entries = [{ address: "TXN3hVukebhyYR31YPCYd7aJAvmUeXu1ab", symbol: "TRX", sdnUid: 58287 }];
        await src.setList(entries, V2);
        expect(await other.fetchList({ since: null })).toEqual({ kind: "ok", value: { changed: true, version: V2, entries } });
        await src.failNext("unknown");
        expect((await other.fetchList({ since: null })).kind).toBe("unknown");
        expect((await other.fetchList({ since: null })).kind).toBe("ok");
        await src.failNext("throw");
        await expect(other.fetchList({ since: null })).rejects.toThrow(/fake sanctions source/);
        await src.reset();
        const r = await other.fetchList({ since: null });
        expect(r.kind === "ok" && r.value.changed && r.value.entries.length).toBe(1000);
      });

      it("a list with no Last-Modified is always a change", async () => {
        const src = createFakeSanctionsSource(fresh());
        const version = { lastModified: null, digest: null, publishDate: null };
        await src.setList([{ address: "T1", symbol: "TRX", sdnUid: 1 }], version);
        expect(await src.fetchList({ since: version })).toMatchObject({ kind: "ok", value: { changed: true } });
      });

      it("a signal that is already aborted is unknown", async () => {
        const src = createFakeSanctionsSource(fresh());
        expect((await src.fetchList({ since: null, signal: AbortSignal.abort() })).kind).toBe("unknown");
      });
    });

    describe("FakeKyc and person screening", () => {
      const shared = () => (mode === "postgres" ? { db: ctx.db } : { store: memoryStore() });
      const ada = { first: "Ada", middle: null, last: "Okonkwo" };

      it("fake lookup returns the set identity", async () => {
        const kyc = createFakeKyc(shared());
        await kyc.setIdentity("bvn", "22222222201", ada);
        expect(await kyc.lookupId({ kind: "bvn", number: "22222222201" })).toEqual({ kind: "ok", value: { name: ada, dob: "1990-01-01" } });
        await kyc.setIdentity("nin", "22222222205", ada, null);
        expect(await kyc.lookupId({ kind: "nin", number: "22222222205" })).toEqual({ kind: "ok", value: { name: ada, dob: null } });
        // A BVN and a NIN with the same digits are different identities.
        expect((await kyc.lookupId({ kind: "nin", number: "22222222201" })).kind).toBe("rejected");
      });

      it("createFakeKyc takes idKinds and confirmKinds", () => {
        expect(createFakeKyc({ ...shared(), idKinds: ["nin"], confirmKinds: [] }).manifest).toEqual({ provider: "fake", idKinds: ["nin"], confirmKinds: [], documents: true, documentNames: true });
        expect(createFakeKyc(shared()).manifest).toEqual({ provider: "fake", idKinds: ["bvn", "nin"], confirmKinds: ["bvn"], documents: true, documentNames: true });
      });

      it("fake confirmId matches the same person", async () => {
        const kyc = createFakeKyc(shared());
        await kyc.setIdentity("bvn", "22222222211", ada, "1985-04-02");
        expect(await kyc.confirmId({ kind: "bvn", number: "22222222211", name: { first: " ada ", middle: "X", last: "OKONKWO" }, dob: "1985-04-02" })).toEqual({
          kind: "ok",
          value: { firstName: { match: true, confidence: 100 }, lastName: { match: true, confidence: 100 }, dob: { match: true, confidence: null } },
        });
        // No date of birth on either side: no dob answer.
        expect(await kyc.confirmId({ kind: "bvn", number: "22222222211", name: ada, dob: null })).toMatchObject({ kind: "ok", value: { dob: null } });
      });

      it("a different first name confirms as a partial match", async () => {
        const kyc = createFakeKyc(shared());
        await kyc.setIdentity("bvn", "22222222212", ada);
        expect(await kyc.confirmId({ kind: "bvn", number: "22222222212", name: { ...ada, first: "Adaeze" }, dob: "1990-01-01" })).toEqual({
          kind: "ok",
          value: { firstName: { match: false, confidence: 0 }, lastName: { match: true, confidence: 100 }, dob: { match: true, confidence: null } },
        });
      });

      it("setConfirmation overrides the answer until clearConfirmation", async () => {
        const kyc = createFakeKyc(shared());
        await kyc.setIdentity("bvn", "22222222213", ada);
        const low = { firstName: { match: true, confidence: 85 }, lastName: { match: true, confidence: 100 }, dob: { match: true, confidence: null } };
        await kyc.setConfirmation("22222222213", low);
        expect(await kyc.confirmId({ kind: "bvn", number: "22222222213", name: ada, dob: "1990-01-01" })).toEqual({ kind: "ok", value: low });
        await kyc.clearConfirmation("22222222213");
        expect(await kyc.confirmId({ kind: "bvn", number: "22222222213", name: ada, dob: "1990-01-01" })).toMatchObject({ value: { firstName: { confidence: 100 } } });
      });

      it("setConfirmRefusal makes confirmId refuse with that code until clearConfirmation", async () => {
        const kyc = createFakeKyc(shared());
        await kyc.setIdentity("bvn", "22222222215", ada);
        await kyc.setConfirmRefusal("22222222215", "UNAUTHORIZED");
        expect(await kyc.confirmId({ kind: "bvn", number: "22222222215", name: ada, dob: "1990-01-01" })).toMatchObject({ kind: "rejected", code: "UNAUTHORIZED" });
        await kyc.clearConfirmation("22222222215");
        expect((await kyc.confirmId({ kind: "bvn", number: "22222222215", name: ada, dob: "1990-01-01" })).kind).toBe("ok");
      });

      it("a BVN ending 99 confirms unknown", async () => {
        const kyc = createFakeKyc(shared());
        await kyc.setIdentity("bvn", "22222222299", ada);
        expect((await kyc.confirmId({ kind: "bvn", number: "22222222299", name: ada, dob: null })).kind).toBe("unknown");
      });

      it("an unset BVN confirms NOT_FOUND", async () => {
        const r = await createFakeKyc(shared()).confirmId({ kind: "bvn", number: "22222222214", name: ada, dob: null });
        expect(r).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
      });

      it("an unset number is NOT_FOUND", async () => {
        const r = await createFakeKyc(shared()).lookupId({ kind: "nin", number: "12345678901" });
        expect(r).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
      });

      it("a number ending 99 is unknown, even when set", async () => {
        const kyc = createFakeKyc(shared());
        await kyc.setIdentity("bvn", "22222222299", ada);
        expect((await kyc.lookupId({ kind: "bvn", number: "22222222299" })).kind).toBe("unknown");
        expect((await kyc.lookupId({ kind: "bvn", number: "33333333399" })).kind).toBe("unknown");
      });

      it("clearIdentity undoes setIdentity, and a second instance on the same store sees it", async () => {
        const s = shared();
        const kyc = createFakeKyc(s);
        await kyc.setIdentity("bvn", "22222222202", ada);
        expect((await createFakeKyc(s).lookupId({ kind: "bvn", number: "22222222202" })).kind).toBe("ok");
        await kyc.clearIdentity("bvn", "22222222202");
        expect(await createFakeKyc(s).lookupId({ kind: "bvn", number: "22222222202" })).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
      });

      it("a submitted document's providerRef is doc_ plus the ref, and it starts pending", async () => {
        const kyc = createFakeKyc(shared());
        const img = new Uint8Array([1, 2, 3]);
        expect(await kyc.submitDocument({ ref: "chk-1", front: img, selfie: img })).toEqual({ kind: "ok", value: { providerRef: "doc_chk-1" } });
        expect(await kyc.documentResult("doc_chk-1")).toEqual({ kind: "ok", value: { status: "pending", name: null } });
      });

      it("setDocumentResult decides the next documentResult, before or after the submission", async () => {
        const kyc = createFakeKyc(shared());
        const img = new Uint8Array([1]);
        await kyc.setDocumentResult("doc_chk-2", "approved", ada);
        await kyc.submitDocument({ ref: "chk-2", front: img, selfie: img });
        expect(await kyc.documentResult("doc_chk-2")).toEqual({ kind: "ok", value: { status: "approved", name: ada } });
        await kyc.setDocumentResult("doc_chk-2", "rejected");
        expect(await kyc.documentResult("doc_chk-2")).toEqual({ kind: "ok", value: { status: "rejected", name: null } });
        // Submitting again keeps the decided result.
        await kyc.submitDocument({ ref: "chk-2", front: img, selfie: img });
        expect((await kyc.documentResult("doc_chk-2"))).toMatchObject({ value: { status: "rejected" } });
      });

      it("clearDocument removes the check, and a later submission starts pending again", async () => {
        const kyc = createFakeKyc(shared());
        const img = new Uint8Array([1]);
        await kyc.setDocumentResult("doc_chk-3", "approved", ada);
        await kyc.clearDocument("doc_chk-3");
        expect(await kyc.documentResult("doc_chk-3")).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
        await kyc.submitDocument({ ref: "chk-3", front: img, selfie: img });
        expect(await kyc.documentResult("doc_chk-3")).toEqual({ kind: "ok", value: { status: "pending", name: null } });
      });

      it("a flagged surname screens as review or blocked, and unflagPerson undoes it", async () => {
        const s = shared();
        const screening = createFakeScreening(s);
        const who = (last: string) => ({ name: { first: "Ada", middle: null, last }, dob: null, country: "NG" as const });
        expect(await screening.screenPerson(who("Flagged"))).toEqual({ kind: "ok", value: { result: "clear" } });
        await screening.flagPerson("Flagged", "review");
        expect(await createFakeScreening(s).screenPerson(who("flagged"))).toEqual({ kind: "ok", value: { result: "review" } });
        await screening.flagPerson("Flagged", "blocked");
        expect(await screening.screenPerson(who("Flagged"))).toEqual({ kind: "ok", value: { result: "blocked" } });
        expect(await screening.screenPerson(who("Other"))).toEqual({ kind: "ok", value: { result: "clear" } });
        await screening.unflagPerson("Flagged");
        expect(await screening.screenPerson(who("Flagged"))).toEqual({ kind: "ok", value: { result: "clear" } });
      });
    });
    {
      let offramp: ReturnType<typeof createFakeOfframp>;
      describeOfframpConformance(`FakeOfframp ${mode}`, () => (offramp = createFakeOfframp(opts())), {
        paymentCount: () => offramp.count(),
        setUnrecognisedStatus: (id) => offramp.setRawStatus(id, "mystery_state"),
      });
    }

    describe("FakeWallet honest transfers and screening", () => {
      const shared = () => (mode === "postgres" ? { db: ctx.db } : { store: memoryStore() });
      const setup = async () => {
        const s = shared();
        const c = createFakeChain(s);
        const wallet = createFakeWallet({ ...s, chain: c });
        const acct = await wallet.createAccount({ userId: `u-${Math.random()}`, label: "main" });
        if (acct.kind !== "ok") throw new Error("expected ok");
        const own = acct.value.addresses.find((a) => a.chain === "base")?.address ?? "";
        return { s, c, wallet, id: acct.value.providerAccountId, own };
      };
      const to = `0x${"cd".repeat(20)}`;

      it("a fake transfer's principal comes from the sender's own base address", async () => {
        const { c, wallet, id, own } = await setup();
        const r = await wallet.transfer({ providerAccountId: id, to, asset: "base:usdc", amount: usd(5_000_000n) });
        if (r.kind !== "ok" || !r.value.txHash) throw new Error("expected ok");
        const tx = await c.transfersInTx("base", r.value.txHash);
        if (tx.kind !== "ok" || tx.value === "not_found") throw new Error("expected transfers");
        const principal = tx.value.find((t) => t.logIndex === 0);
        expect(principal).toMatchObject({ from: own, to, amount: 5_000_000n });
        expect(own).toMatch(/^0x[0-9a-f]{40}$/);
      });

      it("a fake transfer carries a $0.06 fee transfer in the same tx at log index 1", async () => {
        const { c, wallet, id, own } = await setup();
        const r = await wallet.transfer({ providerAccountId: id, to, asset: "base:usdc", amount: usd(5_000_000n) });
        if (r.kind !== "ok" || !r.value.txHash) throw new Error("expected ok");
        const tx = await c.transfersInTx("base", r.value.txHash);
        if (tx.kind !== "ok" || tx.value === "not_found") throw new Error("expected transfers");
        expect(tx.value).toHaveLength(2);
        const fee = tx.value.find((t) => t.logIndex === 1);
        expect(FAKE_NETWORK_FEE).toBe(usd(60_000n));
        expect(fee).toMatchObject({ from: own, to: FAKE_FEE_SINK, amount: FAKE_NETWORK_FEE });
        expect(fee?.blockNumber).toBe(tx.value.find((t) => t.logIndex === 0)?.blockNumber);
        expect(fee?.confirmations).toBeGreaterThanOrEqual(12);
      });

      it("a .77 transfer still emits both transfers and answers unknown", async () => {
        const { c, wallet, id } = await setup();
        const r = await wallet.transfer({ providerAccountId: id, to, asset: "base:usdc", amount: usd(10_770_000n) });
        expect(r.kind).toBe("unknown");
        const scan = await c.transfersTo("base", [to, FAKE_FEE_SINK], 0n);
        if (scan.kind !== "ok") throw new Error("expected ok");
        expect(scan.value.transfers.map((t) => t.logIndex).sort()).toEqual([0, 1]);
        expect(new Set(scan.value.transfers.map((t) => t.txHash)).size).toBe(1);
      });

      it("a .78 transfer answers unknown and moves nothing", async () => {
        const { c, wallet, id } = await setup();
        expect((await wallet.transfer({ providerAccountId: id, to, asset: "base:usdc", amount: usd(10_780_000n) })).kind).toBe("unknown");
        const scan = await c.transfersTo("base", [to, FAKE_FEE_SINK], 0n);
        if (scan.kind !== "ok") throw new Error("expected ok");
        expect(scan.value.transfers).toHaveLength(0);
      });

      it("a fake transfer from an unknown account is rejected and nothing is emitted", async () => {
        const { c, wallet } = await setup();
        const r = await wallet.transfer({ providerAccountId: "fake-acct-nope", to, asset: "base:usdc", amount: usd(5_000_000n) });
        expect(r).toMatchObject({ kind: "rejected", code: "UNKNOWN_ACCOUNT" });
        const scan = await c.transfersTo("base", [to, FAKE_FEE_SINK], 0n);
        if (scan.kind !== "ok") throw new Error("expected ok");
        expect(scan.value.transfers).toHaveLength(0);
      });

      it("no fake wallet owns the fee sink", async () => {
        const { own } = await setup();
        expect(own).not.toBe(FAKE_FEE_SINK);
        expect(FAKE_FEE_SINK).toMatch(/^0x[0-9a-f]{40}$/);
      });

      it("estimateFee on the fake is $0.05", async () => {
        const { wallet, id } = await setup();
        const r = await wallet.estimateFee({ providerAccountId: id, to, asset: "base:usdc", amount: usd(5_000_000n) });
        expect(r).toEqual({ kind: "ok", value: usd(50_000n) });
      });

      it("fake screening is clear by default and blocked after the test route", async () => {
        const s = shared();
        const screening = createFakeScreening(s);
        const addr1 = `0x${"Ab".repeat(20)}`;
        expect(await screening.screenAddress({ chain: "base", address: addr1 })).toEqual({ kind: "ok", value: { result: "clear" } });
        await screening.block(addr1);
        expect(await screening.screenAddress({ chain: "base", address: addr1.toLowerCase() })).toEqual({ kind: "ok", value: { result: "blocked" } });
        expect(await screening.screenAddress({ chain: "base", address: to })).toEqual({ kind: "ok", value: { result: "clear" } });
        // A second instance on the same store sees the block (api and worker share it).
        expect(await createFakeScreening(s).screenAddress({ chain: "base", address: addr1 })).toEqual({ kind: "ok", value: { result: "blocked" } });
        // Tests undo their blocks: the store outlives a test.
        await screening.unblock(addr1.toLowerCase());
        expect(await createFakeScreening(s).screenAddress({ chain: "base", address: addr1 })).toEqual({ kind: "ok", value: { result: "clear" } });
      });
    });

    describe("FakeOfframp semantics", () => {
      // One store shared by the chain, wallet and offramp, as in the api/worker/e2e processes.
      const wiring = () => {
        const store = mode === "postgres" ? undefined : memoryStore();
        const shared = store ? { store } : { db: ctx.db };
        const c = createFakeChain(shared);
        return { chain: c, wallet: createFakeWallet({ ...shared, chain: c }), offramp: createFakeOfframp({ ...shared, chain: c }) };
      };
      const input = (payoutId: string, amount: Usd) => ({
        payoutId,
        amount,
        asset: "base:usdc" as const,
        feeBps: 100,
        feeRecipient: addr(0xfee),
        refundAddress: addr(0xbeef),
        beneficiary: { bankCode: "058", accountNumber: "0123456789", accountName: "ADA OKONKWO" },
        senderName: "Settle",
        narration: "n",
        purpose: "own_account" as const,
        funding: { mode: "deposit_address" as const },
      });
      const start = async (w: ReturnType<typeof wiring>, id: string, amount: Usd) => {
        const init = await w.offramp.initiate(input(id, amount));
        if (init.kind !== "ok" || !init.value.deposit) throw new Error("expected a deposit address");
        const acct = await w.wallet.createAccount({ userId: `u-${id}`, label: "main" });
        if (acct.kind !== "ok") throw new Error("expected ok");
        return { init: init.value, from: acct.value.providerAccountId, address: init.value.deposit.address };
      };
      const statusOf = async (w: ReturnType<typeof wiring>, id: string) => {
        const r = await w.offramp.status(id);
        if (r.kind !== "ok") throw new Error(`expected ok, got ${r.kind}`);
        return r.value;
      };

      it("quotes at 1416.74 with the fee applied", async () => {
        const { offramp } = wiring();
        const q = await offramp.quote({ amount: usd(100_000_000n), country: "NG", asset: "base:usdc", feeBps: 100 });
        expect(q).toMatchObject({ kind: "ok", value: { providerRate: "1416.74", ngnOut: 14_025_726n } });
      });

      it("initiate is awaiting_deposit with a deterministic address and a 30 minute expiry", async () => {
        const w = wiring();
        const { init } = await start(w, "p1", usd(25_000_000n));
        expect(init.status).toBe("awaiting_deposit");
        expect(init.deposit?.address).toMatch(/^0x[0-9a-f]{40}$/);
        expect(init.deposit?.amount).toBe(25_000_000n);
        const ms = (init.deposit?.expiresAt.getTime() ?? 0) - Date.now();
        expect(ms).toBeGreaterThan(29 * 60_000);
        expect(ms).toBeLessThanOrEqual(30 * 60_000);
        const again = await createFakeOfframp(opts()).initiate(input("p1", usd(25_000_000n)));
        expect(again.kind === "ok" && again.value.deposit?.address).toBe(init.deposit?.address);
      });

      it("stays awaiting_deposit until funded, then processing, then completed", async () => {
        const w = wiring();
        const { from, address } = await start(w, "p2", usd(25_000_000n));
        expect((await statusOf(w, "p2")).status).toBe("awaiting_deposit");
        const t = await w.wallet.transfer({ providerAccountId: from, to: address, asset: "base:usdc", amount: usd(25_000_000n) });
        expect(t.kind).toBe("ok");
        const processing = await statusOf(w, "p2");
        expect(processing.status).toBe("processing");
        expect(processing.depositTxHash).toBe(t.kind === "ok" ? t.value.txHash : "");
        expect((await statusOf(w, "p2")).status).toBe("completed");
      });

      it("a wallet transfer shows up on the chain as a confirmed transfer to the deposit address", async () => {
        const w = wiring();
        const { from, address } = await start(w, "p3", usd(25_000_000n));
        await w.wallet.transfer({ providerAccountId: from, to: address, asset: "base:usdc", amount: usd(25_000_000n) });
        const scan = await w.chain.transfersTo("base", [address], 0n);
        if (scan.kind !== "ok") throw new Error("expected ok");
        expect(scan.value.transfers).toHaveLength(1);
        expect(scan.value.transfers[0]).toMatchObject({ amount: 25_000_000n });
        expect(scan.value.transfers[0]?.confirmations).toBeGreaterThanOrEqual(12);
      });

      it(".66 fails after funding and the chain emits a full refund to the refund address, once", async () => {
        const w = wiring();
        const amount = usd(10_660_000n);
        const { from, address } = await start(w, "p4", amount);
        await w.wallet.transfer({ providerAccountId: from, to: address, asset: "base:usdc", amount });
        expect((await statusOf(w, "p4")).status).toBe("failed");
        expect((await statusOf(w, "p4")).status).toBe("failed");
        const scan = await w.chain.transfersTo("base", [addr(0xbeef)], 0n);
        if (scan.kind !== "ok") throw new Error("expected ok");
        expect(scan.value.transfers.map((x) => x.amount)).toEqual([amount]);
        // Lands confirmed, like the wallet's own transfers: nothing else would ever confirm it.
        expect(scan.value.transfers[0]?.confirmations).toBeGreaterThanOrEqual(12);
      });

      it(".66 without a chain only sets the status", async () => {
        const store = memoryStore();
        const wallet = createFakeWallet({ store });
        const offramp = createFakeOfframp({ store });
        const amount = usd(10_660_000n);
        const init = await offramp.initiate(input("p5", amount));
        if (init.kind !== "ok" || !init.value.deposit) throw new Error("expected deposit");
        const acct = await wallet.createAccount({ userId: "u-a", label: "main" });
        if (acct.kind !== "ok") throw new Error("expected ok");
        await wallet.transfer({ providerAccountId: acct.value.providerAccountId, to: init.value.deposit.address, asset: "base:usdc", amount });
        expect(await offramp.status("p5")).toMatchObject({ kind: "ok", value: { status: "failed" } });
      });

      it(".77 transfer is unknown but moved the money", async () => {
        const w = wiring();
        const amount = usd(10_770_000n);
        const { from, address } = await start(w, "p6", amount);
        const t = await w.wallet.transfer({ providerAccountId: from, to: address, asset: "base:usdc", amount });
        expect(t.kind).toBe("unknown");
        expect((await statusOf(w, "p6")).status).toBe("processing");
        const scan = await w.chain.transfersTo("base", [address], 0n);
        expect(scan.kind === "ok" && scan.value.transfers).toHaveLength(1);
      });

      it(".78 transfer is unknown and did not move the money", async () => {
        const w = wiring();
        const amount = usd(10_780_000n);
        const { from, address } = await start(w, "p7", amount);
        const t = await w.wallet.transfer({ providerAccountId: from, to: address, asset: "base:usdc", amount });
        expect(t.kind).toBe("unknown");
        expect((await statusOf(w, "p7")).status).toBe("awaiting_deposit");
        const scan = await w.chain.transfersTo("base", [address], 0n);
        expect(scan.kind === "ok" && scan.value.transfers).toEqual([]);
      });

      it(".88 initiate drifts ngnOut 1% below the quote", async () => {
        const { offramp } = wiring();
        const amount = usd(10_880_000n);
        const q = await offramp.quote({ amount, country: "NG", asset: "base:usdc", feeBps: 100 });
        const i = await offramp.initiate(input("p8", amount));
        if (q.kind !== "ok" || i.kind !== "ok") throw new Error("expected ok");
        expect(i.value.ngnOut).toBe((q.value.ngnOut * 99n) / 100n);
      });

      it("from_account funding starts processing with no deposit, then completes", async () => {
        const w = wiring();
        const init = await w.offramp.initiate({
          ...input("p10", usd(25_000_000n)),
          funding: { mode: "from_account" as const, providerAccountId: "acct-1" },
        });
        expect(init).toMatchObject({ kind: "ok", value: { status: "processing", deposit: null } });
        expect((await statusOf(w, "p10")).status).toBe("completed");
      });

      it("quote and initiate outside the corridor limits are rejected", async () => {
        const { offramp } = wiring();
        for (const amount of [usd(999_999n), usd(10_000_000_001n)]) {
          const q = await offramp.quote({ amount, country: "NG", asset: "base:usdc", feeBps: 100 });
          expect(q).toMatchObject({ kind: "rejected", code: "AMOUNT_OUT_OF_RANGE" });
          const i = await offramp.initiate(input(`range-${amount}`, amount));
          expect(i).toMatchObject({ kind: "rejected", code: "AMOUNT_OUT_OF_RANGE" });
        }
        expect(await offramp.count()).toBe(0);
      });

      it("count includes payouts with a raw, unrecognised status", async () => {
        const w = wiring();
        await start(w, "p11", usd(25_000_000n));
        await w.offramp.setRawStatus("p11", "mystery_state");
        expect(await w.offramp.count()).toBe(1);
        expect(await w.offramp.views()).toEqual([]);
      });

      it(".66 persists no failed status when the refund emit throws, and a retry still refunds once", async () => {
        const store = memoryStore();
        const c = createFakeChain({ store });
        const wallet = createFakeWallet({ store });
        let boom = true;
        const real = c.emit.bind(c);
        const flaky = Object.assign(Object.create(c) as typeof c, { emit: async (...a: Parameters<typeof c.emit>) => { if (boom) throw new Error("emit down"); return real(...a); } });
        const offramp = createFakeOfframp({ store, chain: flaky });
        const amount = usd(10_660_000n);
        const init = await offramp.initiate(input("p12", amount));
        if (init.kind !== "ok" || !init.value.deposit) throw new Error("expected deposit");
        const acct = await wallet.createAccount({ userId: "u-a", label: "main" });
        if (acct.kind !== "ok") throw new Error("expected ok");
        await wallet.transfer({ providerAccountId: acct.value.providerAccountId, to: init.value.deposit.address, asset: "base:usdc", amount });
        await expect(offramp.status("p12")).rejects.toThrow("emit down");
        boom = false;
        expect(await offramp.status("p12")).toMatchObject({ kind: "ok", value: { status: "failed" } });
        expect(await offramp.status("p12")).toMatchObject({ kind: "ok", value: { status: "failed" } });
        const scan = await c.transfersTo("base", [addr(0xbeef)], 0n);
        expect(scan.kind === "ok" && scan.value.transfers).toHaveLength(1);
      });

      it("setStatus forces a status and views lists payouts", async () => {
        const w = wiring();
        await start(w, "p9", usd(25_000_000n));
        await w.offramp.setStatus("p9", "blocked");
        expect((await statusOf(w, "p9")).status).toBe("blocked");
        expect((await w.offramp.views()).map((v) => v.payoutId)).toEqual(["p9"]);
      });
    });

    describe("FakeChain semantics", () => {
      it("emits Base USDC with head+1 block, advancing head", async () => {
        const t = await chain.emit({ to: addr(1), amount: usd(5_000_000n) });
        expect(t).toMatchObject({
          chain: "base",
          tokenContract: USDC_BASE,
          asset: "USDC",
          rawAmount: 5_000_000n,
          amount: 5_000_000n,
          logIndex: 0,
          confirmations: 1,
        });
        expect(t.txHash).toMatch(/^0x[0-9a-f]{64}$/);
        const t2 = await chain.emit({ to: addr(1), amount: usd(1n) });
        expect(t2.blockNumber).toBe(t.blockNumber + 1n);
        const again = await chain.transfersInTx("base", t.txHash);
        expect(again.kind === "ok" && again.value !== "not_found" && again.value[0]?.confirmations).toBe(2);
      });
      it("confirm sets exact confirmations; vanish yields not_found", async () => {
        const t = await chain.emit({ to: addr(2), amount: usd(1n) });
        await chain.confirm(t.txHash, 12);
        const r = await chain.transfersInTx("base", t.txHash);
        expect(r.kind === "ok" && r.value !== "not_found" && r.value[0]?.confirmations).toBe(12);
        await chain.vanish(t.txHash);
        expect(await chain.transfersInTx("base", t.txHash)).toEqual({ kind: "ok", value: "not_found" });
        const scan = await chain.transfersTo("base", [addr(2)], 0n);
        expect(scan.kind === "ok" && scan.value.transfers).toEqual([]);
      });
      it("unknown token contract has null asset and amount", async () => {
        const t = await chain.emit({
          to: addr(3),
          amount: usd(1n),
          tokenContract: "0x" + "ab".repeat(20),
        });
        expect(t.asset).toBeNull();
        expect(t.amount).toBeNull();
      });
      it("transfersTo matches case-insensitively and reports scannedTo = head", async () => {
        const to = "0x" + "AbCdEf".repeat(6) + "1234";
        const t = await chain.emit({ to, amount: usd(7n) });
        const r = await chain.transfersTo("base", [to.toUpperCase().replace("0X", "0x")], 0n);
        expect(r.kind).toBe("ok");
        if (r.kind !== "ok") return;
        expect(r.value.transfers.map((x) => x.txHash)).toEqual([t.txHash]);
        expect(r.value.transfers[0]?.to).toBe(normalizeAddress("base", to));
        expect(r.value.scannedTo).toBe(t.blockNumber);
        const later = await chain.transfersTo("base", [to], t.blockNumber + 1n);
        expect(later.kind === "ok" && later.value.transfers).toEqual([]);
      });
    });

    describe("FakeChain tokenBalances", () => {
      it("the fake reads a wallet's balance from its recorded deposits and transfers out at the pinned block", async () => {
        const w = addr(41);
        const other = addr(42);
        await chain.setHead(9n);
        await chain.emit({ to: w, amount: usd(100n), blockNumber: 10n });
        await chain.emit({ from: w, to: other, amount: usd(40n), blockNumber: 12n });
        const at = async (b: bigint) => {
          const r = await chain.tokenBalances("base", [w], b);
          if (r.kind !== "ok") throw new Error("expected ok");
          return r.value;
        };
        expect(await at(9n)).toEqual([{ address: w, asset: "USDC", amount: 0n }]);
        expect(await at(11n)).toEqual([{ address: w, asset: "USDC", amount: 100n }]);
        expect(await at(12n)).toEqual([{ address: w, asset: "USDC", amount: 60n }]);
      });
      it("setBalance overrides the derived balance and clearBalances restores it", async () => {
        const w = addr(43);
        await chain.emit({ to: w, amount: usd(100n) });
        const head = await chain.head("base");
        if (head.kind !== "ok") throw new Error("head");
        const read = async () => {
          const r = await chain.tokenBalances("base", [w], head.value);
          return r.kind === "ok" ? r.value[0]?.amount : undefined;
        };
        expect(await read()).toBe(100n);
        await chain.setBalance("base", w, "USDC", usd(7n));
        expect(await read()).toBe(7n);
        await chain.setBalance("base", w, "USDC", usd(8n));
        expect(await read()).toBe(8n);
        await chain.clearBalances();
        expect(await read()).toBe(100n);
        await chain.setBalance("base", w, "USDC", usd(9n));
        expect(await read()).toBe(9n);
      });
      it("an address ending dead is left out, and more than 50 addresses is rejected", async () => {
        const dead = `0x${"0".repeat(36)}dead`;
        const r = await chain.tokenBalances("base", [dead, addr(44)], 10n);
        expect(r).toEqual({ kind: "ok", value: [{ address: addr(44), asset: "USDC", amount: 0n }] });
        const many = Array.from({ length: 51 }, (_, i) => addr(i + 100));
        expect((await chain.tokenBalances("base", many, 1n)).kind).toBe("rejected");
      });
    });

    describe("FakeChain ordering", () => {
      it("confirm never lowers the head", async () => {
        const a = await chain.emit({ to: addr(10), amount: usd(1n) });
        await chain.confirm(a.txHash, 12);
        const b = await chain.emit({ to: addr(10), amount: usd(1n) });
        await chain.confirm(a.txHash, 3);
        const r = await chain.transfersTo("base", [addr(10)], 0n);
        expect(b.blockNumber).toBe(a.blockNumber + 11n + 1n);
        expect(r.kind === "ok" && r.value.scannedTo).toBe(b.blockNumber);
      });
      it("concurrent emits get distinct blocks and are visible once scannedTo covers them", async () => {
        const to = addr(11);
        const emitted = await Promise.all(Array.from({ length: 8 }, () => chain.emit({ to, amount: usd(1n) })));
        expect(new Set(emitted.map((e) => e.blockNumber)).size).toBe(8);
        const r = await chain.transfersTo("base", [to], 0n);
        if (r.kind !== "ok") throw new Error("expected ok");
        expect(r.value.transfers).toHaveLength(8);
      });
    });

    describe("other fakes", () => {
      it("FakeFlagOverlay keeps what a test set and merges patches", async () => {
        const o = createFakeFlagOverlay(opts());
        await o.set({ payoutsPaused: true, offrampFromAccount: false });
        await o.set({ payoutsPaused: false });
        expect(await o.flags()).toEqual({ payoutsPaused: false, offrampFromAccount: false });
        // A second handle on the same store (the worker's) sees it.
        if (mode === "postgres") expect(await createFakeFlagOverlay(opts()).flags()).toEqual({ payoutsPaused: false, offrampFromAccount: false });
        // reset clears it, for every handle on the store.
        await o.reset();
        expect(await o.flags()).toEqual({});
        if (mode === "postgres") expect(await createFakeFlagOverlay(opts()).flags()).toEqual({});
      });
      it("FakeWallet is stable per account and retry-safe", async () => {
        const w = createFakeWallet(opts());
        expect(w.manifest).toEqual({
          provider: "fake",
          receive: [{ chain: "base", assets: ["USDC"] }],
          createAccountRetrySafe: true,
          transferRetrySafe: false,
        });
        const a = await w.createAccount({ userId: "u1", label: "main" });
        const b = await w.createAccount({ userId: "u2", label: "main" });
        const a2 = await w.createAccount({ userId: "u1", label: "main" });
        if (a.kind !== "ok" || b.kind !== "ok" || a2.kind !== "ok") throw new Error("expected ok");
        expect(a.value.addresses[0]?.address).toMatch(/^0x[0-9a-f]{40}$/);
        expect(a.value.addresses[0]?.address).not.toBe(b.value.addresses[0]?.address);
        expect(a2.value.providerAccountId).toBe(a.value.providerAccountId);
        expect(a2.value.addresses).toEqual(a.value.addresses);
        expect(a2.value.key?.reveal()).toBe(a.value.key?.reveal());
        expect(JSON.stringify(a.value)).not.toContain(a.value.key?.reveal() ?? "missing");
      });
      it("FakeWallet createAccount is atomic under concurrency", async () => {
        const w = createFakeWallet(opts());
        const rs = await Promise.all(Array.from({ length: 10 }, () => w.createAccount({ userId: "race", label: "main" })));
        const ids = new Set(rs.map((r) => (r.kind === "ok" ? r.value.providerAccountId : "fail")));
        expect(ids.size).toBe(1);
        expect(ids.has("fail")).toBe(false);
        const addrs = new Set(rs.map((r) => (r.kind === "ok" ? r.value.addresses[0]?.address : "fail")));
        expect(addrs.size).toBe(1);
      });
      it("FakeNotifier records sends and extracts the sign-in code", async () => {
        const n = createFakeNotifier(opts());
        await n.send({ channel: "sms", to: "+2348000000001", template: "sign_in_code", data: { code: "111111" } });
        await n.send({ channel: "sms", to: "+2348000000001", template: "sign_in_code", data: { code: "482913" } });
        await n.send({ channel: "email", to: "a@b.co", template: "payment_received", data: { amount: "5" } });
        expect(await n.sent()).toHaveLength(3);
        expect(await n.lastCode("+2348000000001")).toBe("482913");
        expect(await n.lastCode("a@b.co")).toBeUndefined();
      });
      it("FakeVault records escrowed keys after checking they derive the address", async () => {
        const v = createFakeVault(opts());
        const key = ONE.toUpperCase();
        expect(await v.escrow("ref1", secretHandoff(`0x${key}`), { evmAddress: ONE_ADDRESS.toUpperCase().replace("0X", "0x") }))
          .toEqual({ kind: "ok", value: undefined });
        expect(await v.escrowed("ref1")).toBe(`0x${key}`);
        expect(await v.escrowed("nope")).toBeUndefined();
        const other = `0x${"0".repeat(39)}2`;
        expect(await v.escrow("ref2", secretHandoff(ONE), { evmAddress: other })).toMatchObject({
          kind: "rejected",
          code: "ESCROW_KEY_MISMATCH",
        });
        expect(await v.escrow("ref3", secretHandoff("k"), { evmAddress: other })).toMatchObject({ code: "ESCROW_KEY_MISMATCH" });
        expect(await v.escrowed("ref2")).toBeUndefined();
        expect(await v.escrowed("ref3")).toBeUndefined();
      });
      it("FakeWallet keys are real secp256k1 keys that derive every EVM address it returns", async () => {
        const w = createFakeWallet(opts());
        const a = await w.createAccount({ userId: "u1", label: "main" });
        if (a.kind !== "ok") throw new Error("expected ok");
        const key = a.value.key?.reveal() ?? "";
        expect(key).toMatch(/^[0-9a-f]{64}$/);
        const evm = a.value.addresses.filter((x) => x.chain !== "solana");
        expect(evm.length).toBeGreaterThan(0);
        for (const x of evm) expect(x.address).toBe(privateKeyToAccount(`0x${key}`).address.toLowerCase());
        const v = createFakeVault(opts());
        const [first] = evm;
        if (!a.value.key || !first) throw new Error("expected a key and an EVM address");
        expect((await v.escrow("w", a.value.key, { evmAddress: first.address })).kind).toBe("ok");
      });
    });
  });
}

describe("FakeChain emit publishes the transfer before advancing the head", () => {
  it("a head write is always preceded by the transfer being stored", async () => {
    const inner = memoryStore();
    let seenAtHeadWrite = -1;
    const probe = {
      ...inner,
      put: async (ns: string, key: string, value: unknown) => {
        if (ns === "head") seenAtHeadWrite = (await inner.list("transfer")).length;
        return inner.put(ns, key, value);
      },
      raise: async (ns: string, key: string, n: number) => {
        if (ns === "head") seenAtHeadWrite = (await inner.list("transfer")).length;
        return inner.raise(ns, key, n);
      },
    };
    const c = createFakeChain({ store: probe });
    await c.emit({ to: addr(12), amount: usd(1n) });
    expect(seenAtHeadWrite).toBe(1);
  });
});

describe("FakeStore", () => {
  it("memory get returns a copy", async () => {
    const s = memoryStore();
    await s.put("n", "k", { a: 1 });
    const v = await s.get<{ a: number }>("n", "k");
    if (v) v.a = 99;
    expect(await s.get("n", "k")).toEqual({ a: 1 });
  });
});

describe("FakeBanks seed", () => {
  it("lists the seeded banks", async () => {
    const r = await createFakeBanks().banks();
    expect(r).toEqual({
      kind: "ok",
      value: [
        { code: "058", name: "GTBank" },
        { code: "044", name: "Access Bank" },
      ],
    });
  });
  it("rejects with BANK_ACCOUNT_UNRESOLVED", async () => {
    const r = await createFakeBanks().resolveAccount({ bankCode: "044", accountNumber: "9999999999" });
    expect(r).toMatchObject({ kind: "rejected", code: "BANK_ACCOUNT_UNRESOLVED" });
  });
  it("resolves every number from 0800000000 to 0899999999 at a listed bank, so an e2e account can be the only one on its bank account", async () => {
    const banks = createFakeBanks();
    for (const accountNumber of ["0800000000", "0812345678", "0899999999"]) {
      expect(await banks.resolveAccount({ bankCode: "058", accountNumber })).toEqual({ kind: "ok", value: { accountName: "ADA OKONKWO" } });
    }
    expect(await banks.resolveAccount({ bankCode: "044", accountNumber: "0855555555" })).toEqual({ kind: "ok", value: { accountName: "ADA OKONKWO" } });
    // Not a listed bank, or outside the range: as before.
    expect(await banks.resolveAccount({ bankCode: "033", accountNumber: "0812345678" })).toMatchObject({ kind: "rejected", code: "BANK_ACCOUNT_UNRESOLVED" });
    expect(await banks.resolveAccount({ bankCode: "058", accountNumber: "0912345678" })).toMatchObject({ kind: "rejected", code: "BANK_ACCOUNT_UNRESOLVED" });
    expect(await banks.resolveAccount({ bankCode: "058", accountNumber: "081234567" })).toMatchObject({ kind: "rejected", code: "BANK_ACCOUNT_UNRESOLVED" });
  });
});

describe("deterministic clock and ids", () => {
  it("FixedClock advances only when told", () => {
    const c = new FixedClock(new Date("2026-01-01T00:00:00Z"));
    expect(c.now().toISOString()).toBe("2026-01-01T00:00:00.000Z");
    c.advance(1000);
    expect(c.now().toISOString()).toBe("2026-01-01T00:00:01.000Z");
  });
  it("SeqIds yields a predictable sequence", () => {
    const ids = new SeqIds("t");
    expect([ids.id(), ids.id()]).toEqual(["t-1", "t-2"]);
  });
});
