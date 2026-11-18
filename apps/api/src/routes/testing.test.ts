import { createHash, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useTestDb } from "@settle/persistence/testing";
import { compose } from "../compose.js";
import { json, testEnv, useApi } from "../testing/harness.js";

const TEST_ROUTES: Array<["GET" | "POST", string]> = [
  ["POST", "/v1/_test/chain/emit"],
  ["POST", "/v1/_test/chain/confirm"],
  ["GET", "/v1/_test/last-code?contact=ada@example.com"],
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

describe("PROVIDERS=real is refused at startup until Phase 2", () => {
  const t = useTestDb();
  const escrow = generateKeyPairSync("rsa", { modulusLength: 4096 }).publicKey;
  const real = {
    PROVIDERS: "real",
    ENABLE_TEST_ROUTES: "false",
    ONSWITCH_API_KEY: "live_key_123",
    EVM_RPC_BASE: "http://127.0.0.1:1",
    PUBLIC_API_ORIGIN: "https://api.example.test",
    ESCROW_PUBLIC_KEY_PEM: Buffer.from(escrow.export({ type: "spki", format: "pem" }).toString()).toString("base64"),
    ESCROW_KEY_ID: `sha256:${createHash("sha256").update(escrow.export({ type: "spki", format: "der" })).digest("hex")}`,
    ALCHEMY_NOTIFY_TOKEN: "n",
    ALCHEMY_WEBHOOK_ID: "w",
    ALCHEMY_SIGNING_KEY: "s",
  };
  it.each(["local", "ci", "staging"])("SETTLE_ENV=%s", async (SETTLE_ENV) => {
    const env = testEnv(t.ownerUrl, { SETTLE_ENV, ONSWITCH_STAGING_ACCOUNT: "true", ...real });
    await expect(compose(env, { db: t.db })).rejects.toThrow(/PROVIDERS=real .*Phase 2/);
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
