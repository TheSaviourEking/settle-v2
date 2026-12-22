import { newId } from "@settle/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { json, useApi } from "../testing/harness.js";
import { seedMoneyConfig } from "../testing/money.js";

const TEST_ROUTES: Array<["GET" | "POST", string]> = [
  ["POST", "/v1/_test/chain/emit"],
  ["POST", "/v1/_test/chain/confirm"],
  ["POST", "/v1/_test/chain/balance"],
  ["GET", "/v1/_test/last-code?contact=ada@example.com"],
  ["POST", "/v1/_test/config/flags"],
  ["POST", "/v1/_test/screening/block"],
  ["POST", "/v1/_test/screening/person"],
  ["POST", "/v1/_test/kyc/identity"],
  ["POST", "/v1/_test/kyc/document-result"],
  ["POST", "/v1/_test/kyc/decide"],
  ["POST", "/v1/_test/users/tier"],
  ["POST", "/v1/_test/users/frozen"],
  ["POST", "/v1/_test/withdraw-addresses/ripen"],
  ["GET", "/v1/_debug/ip"],
];

describe("test-only routes with PROVIDERS=fake", () => {
  const api = useApi();
  it("last-code reads the fake notifier", async () => {
    await api.call("POST", "/v1/auth/code", { json: { contact: "ada@example.com" } });
    const res = await api.call("GET", "/v1/_test/last-code?contact=ada@example.com");
    expect(res.status).toBe(200);
    expect(String((await json(res))["code"])).toMatch(/^\d{6}$/);
    expect((await api.call("GET", "/v1/_test/last-code")).status).toBe(400);
    expect((await api.call("GET", "/v1/_test/last-code?contact=nobody@example.com")).status).toBe(404);
  });
  it("emit and confirm drive the fake chain", async () => {
    const emit = await api.call("POST", "/v1/_test/chain/emit", { json: { to: `0x${"1".repeat(40)}`, amount: "10000000" } });
    expect(emit.status).toBe(200);
    const { txHash } = (await json(emit)) as { txHash: string };
    expect(txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect((await api.call("POST", "/v1/_test/chain/confirm", { json: { txHash, n: 12 } })).status).toBe(200);
    expect((await api.call("POST", "/v1/_test/chain/confirm", { json: { txHash: "0xnope", n: 12 } })).status).toBe(404);
    expect((await api.call("POST", "/v1/_test/chain/emit", { json: { to: "x", amount: "-1" } })).status).toBe(400);
  });
  it("balance pins an address's balance on the fake chain, over what its transfers add up to", async () => {
    const to = `0x${"2".repeat(40)}`;
    const emit = await api.call("POST", "/v1/_test/chain/emit", { json: { to, amount: "50000000" } });
    const { blockNumber } = (await json(emit)) as { blockNumber: string };
    const chain = api.composed.services.fakes?.chain;
    if (!chain) throw new Error("no fake chain");
    const read = async () => (await chain.tokenBalances("base", [to], BigInt(blockNumber))) as { kind: string; value: Array<{ amount: bigint }> };
    expect((await read()).value[0]?.amount).toBe(50_000_000n);
    const res = await api.call("POST", "/v1/_test/chain/balance", { json: { chain: "base", address: to.toUpperCase().replace("0X", "0x"), asset: "USDC", amount: "20000000" } });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ set: true });
    expect((await read()).value[0]?.amount).toBe(20_000_000n);
    for (const bad of [{ chain: "mars", address: to, asset: "USDC", amount: "1" }, { chain: "base", address: to, asset: "DAI", amount: "1" }, { chain: "base", address: to, asset: "USDC", amount: "-1" }, { chain: "base", address: to, asset: "USDC", amount: "1", extra: 1 }]) {
      expect((await api.call("POST", "/v1/_test/chain/balance", { json: bad })).status, JSON.stringify(bad)).toBe(400);
    }
    await chain.clearBalances();
  });
});

describe("POST /v1/_test/config/flags", () => {
  const api = useApi();
  const post = (body: unknown) => api.call("POST", "/v1/_test/config/flags", { json: body });
  const stored = () => api.composed.services.fakes?.flags.flags();
  // The overlay lives in the fake store, which outlives a test: each test starts from an empty one.
  afterEach(async () => {
    await api.composed.services.fakes?.flags.reset();
  });

  it("sets a flag in the overlay, never in config_versions", async () => {
    const before = await api.t.owner`select 1 from config_versions`;
    const res = await post({ payoutsPaused: true, offrampFromAccount: false });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ overlay: { payoutsPaused: true, offrampFromAccount: false } });
    expect(await api.t.owner`select 1 from config_versions`).toHaveLength(before.length);
    await post({ payoutsPaused: false });
  });

  it("successive patches merge", async () => {
    await post({ payoutsPaused: false, offrampFromAccount: false });
    expect(await json(await post({ payoutsPaused: true }))).toEqual({ overlay: { payoutsPaused: true, offrampFromAccount: false } });
    expect(await json(await post({ offrampFromAccount: true }))).toEqual({ overlay: { payoutsPaused: true, offrampFromAccount: true } });
    expect(await stored()).toEqual({ payoutsPaused: true, offrampFromAccount: true });
    await post({ payoutsPaused: false, offrampFromAccount: false });
  });

  it("the body is strict: an unknown key, a wrong type or an empty body is 400 and changes nothing", async () => {
    await post({ payoutsPaused: false, offrampFromAccount: false });
    for (const bad of [{ payoutsPaused: true, fee: 1 }, { payoutsPaused: "yes" }, { offrampFromAccount: 1 }, {}]) {
      expect((await post(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(await stored()).toEqual({ payoutsPaused: false, offrampFromAccount: false });
  });

  it("sets the phase 4 flags in the overlay", async () => {
    const res = await post({ sendsPaused: true, withdrawalsEnabled: true });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ overlay: { sendsPaused: true, withdrawalsEnabled: true } });
    await post({ sendsPaused: false, withdrawalsEnabled: false });
  });

  it("sets the phase 5 flags in the overlay, and the effective flags follow", async () => {
    await seedMoneyConfig(api);
    const effective = async () => (await api.composed.services.uow.run((r) => r.config.effective("feature_flags", new Date()))).value;
    const res = await post({ tier3Enabled: true, tier2Enabled: false, recoveryEnabled: false });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ overlay: { tier3Enabled: true, tier2Enabled: false, recoveryEnabled: false } });
    expect(await effective()).toMatchObject({ tier3Enabled: true, tier2Enabled: false, recoveryEnabled: false });
    await post({ tier3Enabled: false, tier2Enabled: true, recoveryEnabled: true });
    expect(await effective()).toMatchObject({ tier3Enabled: false, tier2Enabled: true, recoveryEnabled: true });
  });
});

describe("POST /v1/_test/screening/block and /v1/_test/users/tier", () => {
  const api = useApi();
  const address = `0x${"ab".repeat(20)}`;
  it("blocks an address on the fake screening provider", async () => {
    const screening = api.composed.services.screening;
    expect(await screening.screenAddress({ chain: "base", address })).toEqual({ kind: "ok", value: { result: "clear" } });
    try {
      expect((await api.call("POST", "/v1/_test/screening/block", { json: { address } })).status).toBe(200);
      expect(await screening.screenAddress({ chain: "base", address })).toEqual({ kind: "ok", value: { result: "blocked" } });
      expect((await api.call("POST", "/v1/_test/screening/block", { json: {} })).status).toBe(400);
    } finally {
      await api.composed.services.fakes?.screening.unblock(address); // the fake store outlives the test
    }
  });
  it("sets users.tier by username; an unknown username is 404 and a bad tier is 400", async () => {
    await api.t.owner`insert into users (id, username, display_name) values ('0192f0a0-0000-7000-8000-0000000000aa', 'tiered', 'Tia')`;
    const res = await api.call("POST", "/v1/_test/users/tier", { json: { username: "tiered", tier: 2 } });
    expect(res.status).toBe(200);
    expect((await api.t.owner<{ tier: number }[]>`select tier from users where username = 'tiered'`)[0]?.tier).toBe(2);
    expect((await api.call("POST", "/v1/_test/users/tier", { json: { username: "nobody", tier: 2 } })).status).toBe(404);
    expect((await api.call("POST", "/v1/_test/users/tier", { json: { username: "tiered", tier: 9 } })).status).toBe(400);
  });
});

describe("fake kyc and person screening routes", () => {
  const api = useApi();
  const ada = { first: "Ada", middle: null, last: "Okonkwo" };
  const kyc = () => {
    const k = api.composed.services.fakes?.kyc;
    if (!k) throw new Error("fakes.kyc is not wired");
    return k;
  };
  const screening = () => {
    const s = api.composed.services.fakes?.screening;
    if (!s) throw new Error("fakes.screening is not wired");
    return s;
  };
  // The fake store outlives a test: undo everything a test sets.
  afterEach(async () => {
    await kyc().clearIdentity("bvn", "22222222203");
    await screening().unflagPerson("Routetest");
    await kyc().clearDocument("doc_route-chk");
  });

  it("sets the identity a fake lookup returns; a bad body is 400", async () => {
    const lookup = () => api.composed.services.kyc.lookupId({ kind: "bvn", number: "22222222203" });
    expect(await lookup()).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
    expect((await api.call("POST", "/v1/_test/kyc/identity", { json: { kind: "bvn", number: "22222222203", name: ada } })).status).toBe(200);
    // Without a dob, the fake's default one.
    expect(await lookup()).toEqual({ kind: "ok", value: { name: ada, dob: "1990-01-01" } });
    expect((await api.call("POST", "/v1/_test/kyc/identity", { json: { kind: "bvn", number: "22222222203", name: ada, dob: "1985-05-05" } })).status).toBe(200);
    expect(await lookup()).toEqual({ kind: "ok", value: { name: ada, dob: "1985-05-05" } });
    expect((await api.call("POST", "/v1/_test/kyc/identity", { json: { kind: "bvn", number: "22222222203", name: ada, dob: "5 May 1985" } })).status).toBe(400);
    expect((await api.call("POST", "/v1/_test/kyc/identity", { json: { kind: "passport", number: "1", name: ada } })).status).toBe(400);
    expect((await api.call("POST", "/v1/_test/kyc/identity", { json: { kind: "bvn", number: "1", name: ada, extra: 1 } })).status).toBe(400);
  });

  it("sets a document result by providerRef", async () => {
    const img = new Uint8Array([1]);
    await api.composed.services.kyc.submitDocument({ ref: "route-chk", front: img, selfie: img });
    const res = await api.call("POST", "/v1/_test/kyc/document-result", { json: { providerRef: "doc_route-chk", status: "approved", name: ada } });
    expect(res.status).toBe(200);
    expect(await api.composed.services.kyc.documentResult("doc_route-chk")).toEqual({ kind: "ok", value: { status: "approved", name: ada } });
    const review = await api.call("POST", "/v1/_test/kyc/document-result", { json: { providerRef: "doc_route-chk", status: "review" } });
    expect(review.status).toBe(200);
    expect(await api.composed.services.kyc.documentResult("doc_route-chk")).toEqual({ kind: "ok", value: { status: "review", name: null } });
    expect((await api.call("POST", "/v1/_test/kyc/document-result", { json: { providerRef: "doc_route-chk", status: "done" } })).status).toBe(400);
  });

  it("flags a surname for person screening, and clear undoes it", async () => {
    const who = { name: { first: "Ada", middle: null, last: "Routetest" }, dob: null, country: "NG" as const };
    const post = (result: string) => api.call("POST", "/v1/_test/screening/person", { json: { lastName: "Routetest", result } });
    expect((await post("blocked")).status).toBe(200);
    expect(await api.composed.services.screening.screenPerson(who)).toEqual({ kind: "ok", value: { result: "blocked" } });
    expect((await post("clear")).status).toBe(200);
    expect(await api.composed.services.screening.screenPerson(who)).toEqual({ kind: "ok", value: { result: "clear" } });
    expect((await post("maybe")).status).toBe(400);
  });
});

describe("POST /v1/_test/kyc/decide", () => {
  const api = useApi();
  const USER = "0192f0a0-0000-7000-8000-0000000000d1";
  async function pendingDocument(): Promise<string> {
    const id = newId();
    await api.t.owner`insert into users (id, username, display_name, tier) values (${USER}, 'decided', 'Dee', 2)`;
    await api.t.owner`insert into identity_checks (id, user_id, purpose, kind, provider_ref, status, created_at)
      values (${id}, ${USER}, 'tier3', 'document', ${`doc_${id}`}, 'pending', now())`;
    return id;
  }

  it("settles a check through the same path as ops kyc:decide, audited with actor test", async () => {
    const id = await pendingDocument();
    const res = await api.call("POST", "/v1/_test/kyc/decide", { json: { checkId: id, decision: "reject" } });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ status: "rejected" });
    expect(await api.t.owner`select status from identity_checks where id = ${id}`).toEqual([{ status: "rejected" }]);
    expect(await api.t.owner`select actor, action, subject_id from ops_audit`).toEqual([{ actor: "test", action: "kyc:decide:reject", subject_id: id }]);
    // The other decision now conflicts; an unknown check is 404; a bad body is 400.
    expect((await api.call("POST", "/v1/_test/kyc/decide", { json: { checkId: id, decision: "approve" } })).status).toBe(409);
    expect((await api.call("POST", "/v1/_test/kyc/decide", { json: { checkId: newId(), decision: "approve" } })).status).toBe(404);
    expect((await api.call("POST", "/v1/_test/kyc/decide", { json: { checkId: id, decision: "maybe" } })).status).toBe(400);
    expect((await api.call("POST", "/v1/_test/kyc/decide", { json: { checkId: id, decision: "approve", actor: "me" } })).status).toBe(400);
  });
});

describe("POST /v1/_test/kyc/decide on a recovery document", () => {
  const api = useApi({ NOT_ME_TOKEN_SECRET: "not-me-token-secret-0123456789abcdef" });
  const USER = "0192f0a0-0000-7000-8000-0000000000d2";

  it("approving it completes the recovery, as ops kyc:decide does", async () => {
    const checkId = newId();
    const attemptId = newId();
    await seedMoneyConfig(api);
    await api.t.owner`insert into users (id, username, display_name, tier) values (${USER}, 'recovering', 'Rec', 1)`;
    await api.t.owner`insert into contacts (kind, value, user_id) values ('email', 'rec@example.com', ${USER})`;
    const { uow } = api.composed.services;
    await uow.run(async (r) => {
      await r.accounts.insertBankAccount({ userId: USER, bankCode: "058", accountNumber: "0123456789", accountName: "REC", verified: true, now: new Date() });
      const [account] = await r.accounts.listBankAccountsPublic(USER);
      await r.compliance.insertCheck({ id: checkId, userId: USER, purpose: "recovery", kind: "document", number: null, providerRef: `doc_${checkId}`, status: "pending", createdAt: new Date(), decidedAt: null, pairCheckId: null, confirmVerdict: null });
      await r.recovery.insertAttempt({ id: attemptId, tokenSha256: attemptId.replace(/-/g, "").padEnd(64, "0"), expiresAt: new Date(Date.now() + 1_800_000), createdAt: new Date() });
      await r.recovery.advanceAttempt(attemptId, "bank", { userId: USER, bankAccountId: account?.id ?? null, step: "awaiting_review", documentCheckId: checkId, newContact: { kind: "email", value: "rec@new.example" } });
    });
    const res = await api.call("POST", "/v1/_test/kyc/decide", { json: { checkId, decision: "approve" } });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ status: "approved" });
    expect(await api.t.owner`select step from recovery_attempts where id = ${attemptId}`).toEqual([{ step: "done" }]);
    expect(await api.t.owner`select value from contacts where user_id = ${USER}`).toEqual([{ value: "rec@new.example" }]);
  });
});

describe("POST /v1/_test/users/frozen", () => {
  const api = useApi();
  const USER = "0192f0a0-0000-7000-8000-0000000000f1";
  // A fresh user made for this test, left frozen: there is no unfreeze route (only ops clears a freeze).
  it("freezes a user by username through the app role and answers 204; unknown is 404, a bad body 400", async () => {
    await api.t.owner`insert into users (id, username, display_name) values (${USER}, 'frosty', 'Fro')`;
    const res = await api.call("POST", "/v1/_test/users/frozen", { json: { username: "frosty" } });
    expect(res.status).toBe(204);
    const [row] = await api.t.owner<{ frozen: boolean }[]>`select frozen_at is not null as frozen from users where id = ${USER}`;
    expect(row?.frozen).toBe(true);
    // Freezing again is fine; the other users are untouched.
    expect((await api.call("POST", "/v1/_test/users/frozen", { json: { username: "frosty" } })).status).toBe(204);
    expect(await api.t.owner`select 1 from users where frozen_at is not null and id <> ${USER}`).toEqual([]);
    expect((await api.call("POST", "/v1/_test/users/frozen", { json: { username: "nobody" } })).status).toBe(404);
    expect((await api.call("POST", "/v1/_test/users/frozen", { json: {} })).status).toBe(400);
    expect((await api.call("POST", "/v1/_test/users/frozen", { json: { username: "frosty", frozen: false } })).status).toBe(400);
  });
});

describe("POST /v1/_test/withdraw-addresses/ripen", () => {
  const api = useApi();
  const USER = "0192f0a0-0000-7000-8000-0000000000ab";
  const ID = "0192f0a0-0000-7000-8000-0000000000ac";
  const address = `0x${"cd".repeat(20)}`;
  it("ends a saved address's cooling-off now, by username and address in any case; unknown is 404", async () => {
    await api.t.owner`insert into users (id, username, display_name, tier) values (${USER}, 'ripe', 'Rip', 2)`;
    await api.t.owner`insert into withdraw_addresses (id, user_id, chain, address, label, state, usable_from, screened_at, created_at, activated_at)
      values (${ID}, ${USER}, 'base', ${address}, null, 'active', now() + interval '1 day', now(), now(), now())`;
    const res = await api.call("POST", "/v1/_test/withdraw-addresses/ripen", { json: { username: "ripe", address: address.toUpperCase().replace("0X", "0x") } });
    expect(res.status).toBe(200);
    const [row] = await api.t.owner<{ ripe: boolean }[]>`select usable_from <= now() as ripe from withdraw_addresses where id = ${ID}`;
    expect(row?.ripe).toBe(true);
    expect((await api.call("POST", "/v1/_test/withdraw-addresses/ripen", { json: { username: "nobody", address } })).status).toBe(404);
    expect((await api.call("POST", "/v1/_test/withdraw-addresses/ripen", { json: { username: "ripe", address: `0x${"ef".repeat(20)}` } })).status).toBe(404);
    expect((await api.call("POST", "/v1/_test/withdraw-addresses/ripen", { json: { username: "ripe" } })).status).toBe(400);
  });
});

describe("staging screening and tier routes need the test key", () => {
  const KEY = "k".repeat(32);
  const api = useApi({ SETTLE_ENV: "staging", TEST_ROUTES_KEY: KEY });
  it("404 without the key", async () => {
    expect((await api.call("POST", "/v1/_test/screening/block", { json: { address: `0x${"ab".repeat(20)}` } })).status).toBe(404);
    expect((await api.call("POST", "/v1/_test/users/tier", { json: { username: "x", tier: 2 } })).status).toBe(404);
    expect((await api.call("POST", "/v1/_test/users/frozen", { json: { username: "x" } })).status).toBe(404);
    expect((await api.call("POST", "/v1/_test/withdraw-addresses/ripen", { json: { username: "x", address: `0x${"ab".repeat(20)}` } })).status).toBe(404);
  });
});

describe("GET /v1/_debug/ip", () => {
  const api = useApi();
  it("returns the right-most x-forwarded-for entry as the rate-limit bucket", async () => {
    const res = await api.call("GET", "/v1/_debug/ip", { ip: "6.6.6.6, 203.0.113.9" });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ bucket: "203.0.113.9" });
  });
  it("buckets IPv6 by /64 and maps IPv4-mapped addresses to IPv4", async () => {
    expect(await json(await api.call("GET", "/v1/_debug/ip", { ip: "2001:db8:1:2:3:4:5:6" }))).toEqual({ bucket: "2001:db8:1:2::/64" });
    expect(await json(await api.call("GET", "/v1/_debug/ip", { ip: "::ffff:203.0.113.5" }))).toEqual({ bucket: "203.0.113.5" });
  });
  it("is 400 without an address", async () => {
    expect((await api.call("GET", "/v1/_debug/ip", { ip: null })).status).toBe(400);
  });
});

describe("staging /v1/_debug/ip needs the test key", () => {
  const KEY = "k".repeat(32);
  const api = useApi({ SETTLE_ENV: "staging", TEST_ROUTES_KEY: KEY });
  it("is refused (404, like every test route) without the key and served with it", async () => {
    expect((await api.call("GET", "/v1/_debug/ip")).status).toBe(404);
    expect((await api.call("GET", "/v1/_debug/ip", { headers: { "x-settle-test-key": "wrong" } })).status).toBe(404);
    const ok = await api.call("GET", "/v1/_debug/ip", { ip: "203.0.113.9", headers: { "x-settle-test-key": KEY } });
    expect(await json(ok)).toEqual({ bucket: "203.0.113.9" });
  });
});

describe("staging /v1/_test/config/flags needs the test key", () => {
  const KEY = "k".repeat(32);
  const api = useApi({ SETTLE_ENV: "staging", TEST_ROUTES_KEY: KEY });
  it("404 without or with a wrong key and nothing changes; served with the key", async () => {
    const json1 = { json: { payoutsPaused: true } };
    expect((await api.call("POST", "/v1/_test/config/flags", json1)).status).toBe(404);
    expect((await api.call("POST", "/v1/_test/config/flags", { ...json1, headers: { "x-settle-test-key": "wrong" } })).status).toBe(404);
    expect(await api.composed.services.fakes?.flags.flags()).toEqual({});
    expect((await api.call("POST", "/v1/_test/config/flags", { json: { payoutsPaused: false }, headers: { "x-settle-test-key": KEY } })).status).toBe(200);
  });
});

describe("staging test routes need TEST_ROUTES_KEY", () => {
  const KEY = "k".repeat(32);
  const api = useApi({ SETTLE_ENV: "staging", TEST_ROUTES_KEY: KEY });
  it("404 without or with a wrong key, served with the right one", async () => {
    const path = "/v1/_test/last-code?contact=nobody@example.com";
    expect((await api.call("GET", path)).status).toBe(404);
    expect((await api.call("GET", path, { headers: { "x-settle-test-key": "wrong" } })).status).toBe(404);
    // The route's own 404 ("No code sent") proves the gate let the request through.
    const ok = await api.call("GET", path, { headers: { "x-settle-test-key": KEY } });
    expect(JSON.stringify(await json(ok))).toContain("No code sent");
  });
});

describe("test-only routes are absent without ENABLE_TEST_ROUTES", () => {
  const api = useApi({ ENABLE_TEST_ROUTES: "false" });
  it.each(TEST_ROUTES)("%s %s is 404", async (method, path) => {
    expect((await api.call(method, path, method === "POST" ? { json: {} } : {})).status).toBe(404);
  });
});
