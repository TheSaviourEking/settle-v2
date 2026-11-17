import { describe, expect, it } from "vitest";
import { loadEnv } from "./env.js";

const base = {
  NODE_ENV: "development",
  PROVIDERS: "fake",
  DATABASE_URL: "postgres://o:o@localhost:5432/settle",
  DATABASE_APP_URL: "postgres://a:a@localhost:5432/settle",
  CODE_PEPPER: "p".repeat(32),
  WEB_ORIGIN: "http://localhost:3000/",
  CHAIN_HOOK_SECRET: "h".repeat(24),
};
const prod = {
  ...base,
  NODE_ENV: "production",
  PROVIDERS: "real",
  ONSWITCH_API_KEY: "live_abc",
  EVM_RPC_BASE: "https://rpc.example/base",
  WEB_ORIGIN: "https://settleme.cash",
};

describe("loadEnv", () => {
  it("parses a development environment with defaults", () => {
    const e = loadEnv(base);
    expect(e).toMatchObject({ providers: "fake", nodeEnv: "development", apiPort: 4000, trustProxy: false, baseStartBlock: 1n });
    expect(e.webOrigin).toBe("http://localhost:3000");
  });
  it("parses TRUST_PROXY and BASE_START_BLOCK", () => {
    const e = loadEnv({ ...base, TRUST_PROXY: "true", BASE_START_BLOCK: "12345678901234567890" });
    expect(e.trustProxy).toBe(true);
    expect(e.baseStartBlock).toBe(12345678901234567890n);
    expect(() => loadEnv({ ...base, TRUST_PROXY: "yes" })).toThrow();
    expect(() => loadEnv({ ...base, BASE_START_BLOCK: "-1" })).toThrow();
  });
  it("BASE_START_BLOCK is at least 1: block 0 is never a deploy block", () => {
    expect(() => loadEnv({ ...base, BASE_START_BLOCK: "0" })).toThrow(/BASE_START_BLOCK/);
    expect(() => loadEnv({ ...base, BASE_START_BLOCK: "000" })).toThrow(/BASE_START_BLOCK/);
    expect(loadEnv({ ...base, BASE_START_BLOCK: "1" }).baseStartBlock).toBe(1n);
  });
  it("fails fast on missing or weak values", () => {
    expect(() => loadEnv({})).toThrow(/DATABASE_APP_URL/);
    expect(() => loadEnv({ ...base, CODE_PEPPER: "short" })).toThrow(/CODE_PEPPER/);
    expect(() => loadEnv({ ...base, CHAIN_HOOK_SECRET: "" })).toThrow(/CHAIN_HOOK_SECRET/);
    expect(() => loadEnv({ ...base, PROVIDERS: "maybe" })).toThrow(/PROVIDERS/);
  });
  it("NODE_ENV has no default: an unset value fails", () => {
    const rest: Record<string, string | undefined> = { ...base, NODE_ENV: undefined };
    expect(() => loadEnv(rest)).toThrow(/NODE_ENV/);
  });
  it("ENABLE_TEST_ROUTES defaults to false and is refused in production", () => {
    expect(loadEnv(base).enableTestRoutes).toBe(false);
    expect(loadEnv({ ...base, ENABLE_TEST_ROUTES: "true" }).enableTestRoutes).toBe(true);
    expect(() => loadEnv({ ...prod, ENABLE_TEST_ROUTES: "true" })).toThrow(/ENABLE_TEST_ROUTES/);
  });
  it("loadEnv refuses fake providers in production", () => {
    expect(() => loadEnv({ ...prod, PROVIDERS: "fake" })).toThrow(/PROVIDERS=fake/);
  });
  it("loadEnv refuses sandbox key in production", () => {
    expect(() => loadEnv({ ...prod, ONSWITCH_API_KEY: "sandbox_123" })).toThrow(/sandbox/);
  });
  it("accepts a real production environment", () => {
    expect(loadEnv(prod)).toMatchObject({ nodeEnv: "production", providers: "real" });
  });
  it("real providers need their credentials", () => {
    const noKey: Record<string, string | undefined> = { ...prod, ONSWITCH_API_KEY: undefined };
    const noRpc: Record<string, string | undefined> = { ...prod, EVM_RPC_BASE: undefined };
    expect(() => loadEnv(noKey)).toThrow(/ONSWITCH_API_KEY/);
    expect(() => loadEnv(noRpc)).toThrow(/EVM_RPC_BASE/);
  });
  it("a sandbox key is allowed outside production", () => {
    expect(loadEnv({ ...base, PROVIDERS: "real", ONSWITCH_API_KEY: "sandbox_1", EVM_RPC_BASE: "http://x" }).onswitchApiKey).toBe("sandbox_1");
  });
});
