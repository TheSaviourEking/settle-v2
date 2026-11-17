import { describe, expect, it } from "vitest";
import { useTestDb } from "@settle/persistence/testing";
import { compose } from "../compose.js";
import { json, testEnv, useApi } from "../testing/harness.js";

const TEST_ROUTES: Array<["GET" | "POST", string]> = [
  ["POST", "/v1/_test/chain/emit"],
  ["POST", "/v1/_test/chain/confirm"],
  ["GET", "/v1/_test/last-code?contact=ada@example.com"],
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

describe("PROVIDERS=real is refused at startup until Phase 2", () => {
  const t = useTestDb();
  it.each(["development", "test", "production"])("NODE_ENV=%s", async (nodeEnv) => {
    const env = testEnv(t.ownerUrl, { NODE_ENV: nodeEnv, ENABLE_TEST_ROUTES: "false", PROVIDERS: "real", ONSWITCH_API_KEY: "live_key_123", EVM_RPC_BASE: "http://127.0.0.1:1" });
    await expect(compose(env, { db: t.db })).rejects.toThrow(/PROVIDERS=real .*Phase 2/);
  });
});

describe("test-only routes are absent without ENABLE_TEST_ROUTES", () => {
  const api = useApi({ ENABLE_TEST_ROUTES: "false" });
  it.each(TEST_ROUTES)("%s %s is 404", async (method, path) => {
    expect((await api.call(method, path, method === "POST" ? { json: {} } : {})).status).toBe(404);
  });
});
