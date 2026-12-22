import { newId, ngn, usd } from "@settle/contracts";
import { FixedClock } from "@settle/fakes";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ALCHEMY_KEY, HOOK_SECRET, json, sign, signUpUser, useApi } from "../testing/harness.js";

const NOW = new Date("2026-11-16T10:00:00.000Z");
const clock = new FixedClock(NOW);
const api = useApi({}, { clock });
const HASH = `0x${"ab".repeat(32)}`;
// Whitespace and key order that JSON.stringify(JSON.parse(x)) would not reproduce.
const RECEIVE = `{ "type":"receive",  "asset":"base:usdc",\n "hash":"${HASH}", "timestamp":"2001-01-01T00:00:00Z" }`;

const post = (path: string, body: string | Uint8Array, headers: Record<string, string> = {}) =>
  api.call("POST", path, { body, headers: { "content-type": "application/json", ...headers }, origin: null });
const hookRows = () => api.t.owner<{ source: string; raw: Buffer; signature: string | null; body_sha256: string }[]>`
  select source, raw, signature, body_sha256 from inbound_webhooks`;
const hints = () => api.t.owner<{ topic: string; key: string; payload: Record<string, string> }[]>`
  select topic, key, payload from outbox`;

describe("POST /v1/hooks/onswitch", () => {
  it("a bad signature is 401 and stores nothing", async () => {
    for (const headers of [{ "x-switch-signature": sign(RECEIVE, "wrong-key") }, { "x-switch-signature": "nothex" }, {}]) {
      const res = await post("/v1/hooks/onswitch", RECEIVE, headers);
      expect(res.status).toBe(401);
    }
    // A signature over different bytes (re-serialised JSON) never verifies.
    const reserialised = JSON.stringify(JSON.parse(RECEIVE));
    expect((await post("/v1/hooks/onswitch", RECEIVE, { "x-switch-signature": sign(reserialised) })).status).toBe(401);
    expect(await hookRows()).toEqual([]);
    expect(await hints()).toEqual([]);
  });

  it("a good signature stores the exact bytes and enqueues a deposit.hint stamped by the server clock", async () => {
    const sig = sign(RECEIVE);
    const res = await post("/v1/hooks/onswitch", RECEIVE, { "x-switch-signature": sig });
    expect(res.status).toBe(200);
    const rows = await hookRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.source).toBe("onswitch");
    expect(rows[0]?.raw.toString("utf8")).toBe(RECEIVE);
    expect(rows[0]?.signature).toBe(sig);
    expect(rows[0]?.body_sha256).toBe(createHash("sha256").update(RECEIVE).digest("hex"));
    const queued = await hints();
    expect(queued).toEqual([
      { topic: "deposit.hint", key: `hook:base:${HASH}`, payload: { chain: "base", txHash: HASH, firstSeenAt: NOW.toISOString() } },
    ]);
  });

  it("a replayed body is stored once and still answers 200", async () => {
    const sig = sign(RECEIVE);
    expect((await post("/v1/hooks/onswitch", RECEIVE, { "x-switch-signature": sig })).status).toBe(200);
    expect((await post("/v1/hooks/onswitch", RECEIVE, { "x-switch-signature": sig })).status).toBe(200);
    expect(await hookRows()).toHaveLength(1);
    expect(await hints()).toHaveLength(1);
  });

  it("a verified body that is not a deposit is stored and answers 200 with no hint", async () => {
    const status = JSON.stringify({ reference: "r1", status: "completed", type: "OFFRAMP" });
    expect((await post("/v1/hooks/onswitch", status, { "x-switch-signature": sign(status) })).status).toBe(200);
    expect((await post("/v1/hooks/onswitch", "{}", { "x-switch-signature": sign("{}") })).status).toBe(200);
    expect(await hookRows()).toHaveLength(2);
    expect(await hints()).toEqual([]);
  });

  it("a payment webhook for one of our payouts enqueues payout.track keyed by payout and webhook, once per body", async () => {
    const ada = await signUpUser(api, "ada");
    const [bank] = await api.t.owner<{ id: string }[]>`select id from bank_accounts where user_id = ${ada.userId}`;
    const payoutId = newId();
    const quoteId = newId();
    const v = { feeVersion: 1, riskVersion: 1, limitsVersion: 1 };
    await api.composed.services.uow.run(async (r) => {
      await r.payouts.insertQuote({
        id: quoteId, userId: ada.userId, bankAccountId: bank?.id ?? "", amountUsd: usd(4_000_000n), feeBps: 80, feeUsd: usd(32_000n), providerRate: "1416.74",
        effectiveRate: "1416.74", ngnGrossKobo: ngn(1n), feeNgnKobo: ngn(0n), ngnNetKobo: ngn(1n), expiresAt: NOW, providerExpiresAt: NOW, createdAt: NOW, ...v,
      });
      await r.payouts.insert({
        id: payoutId, userId: ada.userId, serial: "STL-HOOK-0001", quoteId, bankAccountId: bank?.id ?? "", bankLabel: "GTBank ···6789", amountUsd: usd(4_000_000n),
        feeUsd: usd(32_000n), feeBps: 80, ngnNetKobo: ngn(1n), effectiveRate: "1416.74", fundingMode: "deposit_address", createdAt: NOW, ...v,
      });
    });
    const body = JSON.stringify({ status: "COMPLETED", type: "OFFRAMP", reference: payoutId });
    expect((await post("/v1/hooks/onswitch", body, { "x-switch-signature": sign(body) })).status).toBe(200);
    expect((await post("/v1/hooks/onswitch", body, { "x-switch-signature": sign(body) })).status).toBe(200); // replayed
    const [row] = await api.t.owner<{ id: string }[]>`select id from inbound_webhooks where source = 'onswitch'`;
    // The status itself is never taken from the webhook: the worker reads it from the provider.
    // Sign-up queues its own two messages.
    expect((await hints()).filter((m) => m.topic !== "wallet.provision" && m.topic !== "notify.account")).toEqual([{ topic: "payout.track", key: `${payoutId}:${row?.id}`, payload: { payoutId } }]);
  });

  it("rejects a body over 256 KB", async () => {
    const big = new Uint8Array(256 * 1024 + 1).fill(97);
    const res = await post("/v1/hooks/onswitch", big, { "x-switch-signature": sign(big) });
    expect(res.status).toBe(413);
    expect(await hookRows()).toEqual([]);
  });

  it("is signature-gated even with a browser origin header and no cookie", async () => {
    const res = await api.call("POST", "/v1/hooks/onswitch", { body: RECEIVE, origin: "https://evil.example" });
    expect(res.status).toBe(401);
  });

  it("the app role may read and insert inbound_webhooks but never update or delete", async () => {
    await post("/v1/hooks/onswitch", RECEIVE, { "x-switch-signature": sign(RECEIVE) });
    const app = api.t.db.$client;
    await expect(app`update inbound_webhooks set source = 'x'`).rejects.toThrow(/permission denied/);
    await expect(app`delete from inbound_webhooks`).rejects.toThrow(/permission denied/);
    expect((await app`select id from inbound_webhooks`).length).toBe(1);
  });
});

describe("POST /v1/hooks/chain", () => {
  const body = JSON.stringify({ chain: "base", txHash: HASH.toUpperCase().replace("0X", "0x") });

  it("needs the shared secret header", async () => {
    for (const headers of [{}, { "x-settle-hook": "wrong" }, { "x-settle-hook": HOOK_SECRET + "x" }, { "x-settle-hook": "" }]) {
      expect((await post("/v1/hooks/chain", body, headers)).status).toBe(401);
    }
    expect(await hookRows()).toEqual([]);
    expect(await hints()).toEqual([]);
  });

  it("enqueues a hook hint for a valid {chain, txHash}; the secret is never stored", async () => {
    const res = await post("/v1/hooks/chain", body, { "x-settle-hook": HOOK_SECRET });
    expect(res.status).toBe(200);
    expect(await hints()).toEqual([
      { topic: "deposit.hint", key: `hook:base:${HASH}`, payload: { chain: "base", txHash: HASH, firstSeenAt: NOW.toISOString() } },
    ]);
    const rows = await hookRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "chain", signature: null });
    expect(rows[0]?.raw.toString("utf8")).toBe(body);
  });

  it("validates the body", async () => {
    for (const bad of ["{}", "nope", JSON.stringify({ chain: "doge", txHash: HASH }), JSON.stringify({ chain: "base", txHash: "0x12" }), JSON.stringify({ chain: "base", txHash: HASH, firstSeenAt: "2001-01-01" }).replace("{", "[")]) {
      const res = await post("/v1/hooks/chain", bad, { "x-settle-hook": HOOK_SECRET });
      expect(res.status).toBe(400);
      expect((await json(res))["error"]).toMatchObject({ code: "VALIDATION" });
    }
  });

  it("refuses a chain that is not payable (Phase 1: base only) and enqueues nothing", async () => {
    for (const chain of ["ethereum", "bsc", "solana"]) {
      const txHash = chain === "solana" ? "5".repeat(87) : HASH;
      const res = await post("/v1/hooks/chain", JSON.stringify({ chain, txHash }), { "x-settle-hook": HOOK_SECRET });
      expect(res.status, chain).toBe(400);
      expect((await json(res))["error"]).toMatchObject({ code: "VALIDATION" });
    }
    expect(await hints()).toEqual([]);
    expect(await hookRows()).toEqual([]);
  });

  it("a client-supplied time is ignored", async () => {
    const withTime = JSON.stringify({ chain: "base", txHash: HASH, firstSeenAt: "2001-01-01T00:00:00Z" });
    expect((await post("/v1/hooks/chain", withTime, { "x-settle-hook": HOOK_SECRET })).status).toBe(200);
    expect((await hints())[0]?.payload["firstSeenAt"]).toBe(NOW.toISOString());
  });
});

describe("POST /v1/hooks/alchemy", () => {
  const H1 = `0x${"a".repeat(63)}1`;
  const H2 = `0x${"b".repeat(63)}2`;
  const activity = (hash: string) => `{ "blockNum":"0x1", "hash":"${hash}", "fromAddress":"0x${"1".repeat(40)}", "toAddress":"0x${"2".repeat(40)}", "asset":"USDC", "category":"token" }`;
  const payload = (network: string, ...hashes: string[]) =>
    `{ "webhookId":"wh_test", "id":"whevt_test",\n "createdAt":"2026-11-17T09:30:00.000Z", "type":"ADDRESS_ACTIVITY",\n "event":{ "network":"${network}", "activity":[ ${hashes.map(activity).join(", ")} ] } }`;
  const BODY = payload("BASE_MAINNET", H1, H1.toUpperCase().replace("0X", "0x"), H2);
  const hdr = (body: string, key = ALCHEMY_KEY) => ({ "x-alchemy-signature": sign(body, key) });

  it("a missing or bad signature is 401 and stores nothing", async () => {
    for (const headers of [{}, hdr(BODY, "wrong-key"), { "x-alchemy-signature": "nothex" }, hdr(JSON.stringify(JSON.parse(BODY)))]) {
      expect((await post("/v1/hooks/alchemy", BODY, headers)).status).toBe(401);
    }
    expect(await hookRows()).toEqual([]);
    expect(await hints()).toEqual([]);
  });

  it("stores the exact bytes and enqueues one hook hint per tx hash, stamped by the server clock", async () => {
    const res = await post("/v1/hooks/alchemy", BODY, hdr(BODY));
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ received: true });
    const rows = await hookRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "alchemy", signature: sign(BODY, ALCHEMY_KEY) });
    expect(rows[0]?.raw.toString("utf8")).toBe(BODY);
    expect((await hints()).map((h) => h.key).sort()).toEqual([`hook:base:${H1}`, `hook:base:${H2}`]);
    for (const h of await hints()) expect(h).toMatchObject({ topic: "deposit.hint", payload: { chain: "base", firstSeenAt: NOW.toISOString() } });
  });

  it("a replayed body is stored once and enqueues no second message", async () => {
    expect((await post("/v1/hooks/alchemy", BODY, hdr(BODY))).status).toBe(200);
    expect((await post("/v1/hooks/alchemy", BODY, hdr(BODY))).status).toBe(200);
    expect(await hookRows()).toHaveLength(1);
    expect(await hints()).toHaveLength(2);
  });

  it("a network that is not payable answers 200 and enqueues nothing", async () => {
    const eth = payload("ETH_MAINNET", H1);
    expect((await post("/v1/hooks/alchemy", eth, hdr(eth))).status).toBe(200);
    expect(await hints()).toEqual([]);
  });
});
