import { parseUsd } from "@settle/contracts";
import { describeBankDirectoryConformance, describeWalletProviderConformance } from "@settle/fakes/conformance";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createOnSwitch, type Logger } from "./index.js";
import { onSwitchWebhookToHints, verifyOnSwitchWebhook } from "./index.js";

const fx = (n: string): string => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fxJson = (n: string): any => JSON.parse(fx(n));
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const KNOWN = fxJson("lookup_ok.json").data;
const UNKNOWN_ACCT = { bankCode: "000013", accountNumber: "0000000099" };
const BAD_ACCT = { bankCode: "000013", accountNumber: "0000000002" };

const json = (body: unknown, status = 200): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;
function fakeFetch(h: Handler): { fetch: typeof fetch; calls: Array<{ url: URL; init: RequestInit }> } {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  return {
    calls,
    fetch: (async (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      calls.push({ url, init });
      return h(url, init);
    }) as typeof fetch,
  };
}

const routes: Handler = (url, init) => {
  const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
  if (url.pathname === "/institution") return json(fx("institutions.json"));
  if (url.pathname === "/institution/lookup") {
    const n = body.beneficiary?.account_number;
    if (n === UNKNOWN_ACCT.accountNumber) return json({ success: false, message: "upstream" }, 503);
    if (n === BAD_ACCT.accountNumber) return json(fx("lookup_failed.json"), 400);
    return json(fx("lookup_ok.json"));
  }
  if (url.pathname === "/wallet/create") return json(fx("wallet_create.json"));
  if (/^\/wallet\/[^/]+\/balance$/.test(url.pathname)) return json(fx("balance.json"));
  return json({ success: false, message: "nope" }, 404);
};

const make = (h: Handler = routes, extra: { logger?: Logger } = {}) => {
  const f = fakeFetch(h);
  const os = createOnSwitch({ baseUrl: "https://api.onswitch.xyz", apiKey: "sk_live_SECRETKEY", fetch: f.fetch, ...extra });
  return { ...os, calls: f.calls };
};

describeBankDirectoryConformance("onswitch (fixtures)", () => make().banks, {
  knownAccount: () => ({ bankCode: "000013", accountNumber: KNOWN.account_number, accountName: KNOWN.account_name }),
  unresolvableAccount: () => BAD_ACCT,
  unknownAccount: () => UNKNOWN_ACCT,
});
describeWalletProviderConformance("onswitch (fixtures)", () => make().wallet);

describe("http", () => {
  it("sends x-service-key and parses institutions", async () => {
    const { banks, calls } = make();
    const r = await banks.banks();
    expect(r.kind).toBe("ok");
    expect(calls[0]?.init.headers).toMatchObject({ "x-service-key": "sk_live_SECRETKEY" });
    expect(calls[0]?.url.href).toContain("https://api.onswitch.xyz/institution");
  });

  it("5xx and network failure map to unknown; 400 maps to rejected", async () => {
    expect((await make(() => json({ success: false, message: "x" }, 502)).banks.banks()).kind).toBe("unknown");
    expect(
      (await make(() => { throw new TypeError("fetch failed"); }).banks.banks()).kind,
    ).toBe("unknown");
    const r = await make(() => json({ success: false, message: "bad country" }, 400)).banks.banks();
    expect(r).toMatchObject({ kind: "rejected", code: "PROVIDER_REJECTED", message: "bad country" });
  });

  it("2xx with success:false is rejected; failed name lookup is BANK_ACCOUNT_UNRESOLVED", async () => {
    const r = await make(() => json(fx("lookup_failed.json"))).banks.resolveAccount(BAD_ACCT);
    expect(r).toMatchObject({ kind: "rejected", code: "BANK_ACCOUNT_UNRESOLVED" });
    const r2 = await make(() => json({ success: false, message: "denied" })).wallet.createAccount({ userId: "u", label: "x" });
    expect(r2).toMatchObject({ kind: "rejected", code: "PROVIDER_REJECTED" });
  });

  it("never follows redirects, so the service key cannot leave the origin", async () => {
    const { banks, calls } = make();
    await banks.banks();
    expect(calls[0]?.init.redirect).toBe("error");
  });

  it("401 and 403 are PROVIDER_REJECTED even for lookups, and logged as errors", async () => {
    for (const status of [401, 403]) {
      const errors: string[] = [];
      const logger: Logger = { info() {}, warn() {}, error: (m) => errors.push(m) };
      const r = await make(() => json({ success: false, message: "bad key" }, status), { logger }).banks.resolveAccount(BAD_ACCT);
      expect(r).toMatchObject({ kind: "rejected", code: "PROVIDER_REJECTED" });
      expect(errors.length).toBe(1);
    }
  });

  it("a timeout maps to unknown", async () => {
    const h: Handler = (_u, init) =>
      new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "TimeoutError"))));
    const f = fakeFetch(h);
    const os = createOnSwitch({ baseUrl: "https://x.test", apiKey: "k", fetch: f.fetch, timeoutMs: 20 });
    expect((await os.banks.banks()).kind).toBe("unknown");
  });

  it("a response that does not match the schema is unknown", async () => {
    expect((await make(() => json({ success: true, data: { nope: 1 } })).banks.banks()).kind).toBe("unknown");
    expect((await make(() => json("<html>")).banks.banks()).kind).toBe("unknown");
  });

  it("rate limits to 5 requests per second on an injected clock", async () => {
    let t = 0;
    const waits: number[] = [];
    const f = fakeFetch(routes);
    const os = createOnSwitch({
      baseUrl: "https://x.test",
      apiKey: "k",
      fetch: f.fetch,
      clock: { now: () => new Date(t) },
      sleep: async (ms) => { waits.push(ms); t += ms; },
    });
    for (let i = 0; i < 7; i++) await os.banks.banks();
    expect(waits.length).toBe(2);
    expect(waits.every((w) => w > 0 && w <= 200)).toBe(true);
    expect(f.calls.length).toBe(7);
  });
});

describe("wallet", () => {
  it("createAccount maps declared chains, lowercases EVM, wraps the key", async () => {
    const { wallet, calls } = make();
    const r = await wallet.createAccount({ userId: "u1", label: "Wallet for u1" });
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    const src = fxJson("wallet_create.json").data;
    expect(calls[0]?.url.pathname).toBe("/wallet/create");
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({ name: "Wallet for u1" });
    expect(r.value.providerAccountId).toBe(src.id);
    expect(r.value.addresses.map((a) => a.chain).sort()).toEqual(["base", "bsc", "ethereum", "solana"]);
    expect(r.value.addresses.find((a) => a.chain === "solana")?.address).toBe(src.address.SOLANA);
    const evm = r.value.addresses.find((a) => a.chain === "base");
    expect(evm?.address).toBe(src.address.BASE.toLowerCase());
    expect(src.address.BASE).not.toBe(evm?.address); // fixture really is mixed case
    expect(r.value.key?.reveal()).toBe(src.private_key);
    expect(JSON.stringify(r.value)).not.toContain(src.private_key);
  });

  it("manifest", () => {
    expect(make().wallet.manifest).toEqual({
      provider: "onswitch",
      receive: [{ chain: "base", assets: ["USDC"] }],
      createAccountRetrySafe: true,
    });
  });

  it("balance ignores ETH/SOL gas tokens and counts only usdc/usdt", async () => {
    const r = await make().wallet.balances("abc");
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    const total = r.value.reduce((s, b) => s + b.amount, 0n);
    expect(total).toBe(parseUsd("0.036598") + parseUsd("0.026946"));
    expect(r.value.every((b) => b.asset === "USDC" || b.asset === "USDT")).toBe(true);
    expect(r.value.find((b) => b.chain === "ethereum" && b.asset === "USDT")?.amount).toBe(parseUsd("0.026946"));
  });

  it("balance parses amounts from the literal, never via float arithmetic", async () => {
    const body = `{"success":true,"message":"ok","data":{"balance":1,"balance_in_usd":1,"breakdown":[{"id":"base:usdc","balance":0.1,"balance_in_usd":0.1},{"id":"base:usdt","balance":0.2,"balance_in_usd":0.2},{"id":"base:eth","balance":5,"balance_in_usd":9000}]}}`;
    const r = await make(() => json(body)).wallet.balances("abc");
    if (r.kind !== "ok") throw new Error("expected ok");
    expect(r.value.reduce((s, b) => s + b.amount, 0n)).toBe(300_000n);
  });

  it("an unparseable amount makes the balance unknown", async () => {
    const body = `{"success":true,"message":"ok","data":{"breakdown":[{"id":"base:usdc","balance":1e-7,"balance_in_usd":0}]}}`;
    expect((await make(() => json(body)).wallet.balances("abc")).kind).toBe("unknown");
  });

  it("private key never appears in logs or evidence", async () => {
    const lines: string[] = [];
    const logger: Logger = { info: (m, c) => lines.push(m + JSON.stringify(c ?? {})), warn: (m, c) => lines.push(m + JSON.stringify(c ?? {})), error: (m, c) => lines.push(m + JSON.stringify(c ?? {})) };
    const key = fxJson("wallet_create.json").data.private_key as string;
    const ok = await make(routes, { logger }).wallet.createAccount({ userId: "u", label: "l" });
    expect(ok.kind).toBe("ok");
    // failure path echoing the key back in the body must not leak it either
    const bad = await make(() => json({ success: false, message: `boom ${key}`, private_key: key }, 500), { logger }).wallet.createAccount({ userId: "u", label: "l" });
    const all = lines.join("\n") + JSON.stringify(ok.kind === "ok" ? { ...ok.value, key: undefined } : ok) + JSON.stringify(bad);
    expect(all).not.toContain(key);
    expect(all).not.toContain("sk_live_SECRETKEY");
    expect(lines.length).toBeGreaterThan(0);
  });
});

describe("webhooks", () => {
  const body = fx("webhook_receive.json");
  const sig = fx("webhook_receive.sig").trim();

  it("verifies signature over raw bytes, not re-serialised JSON", () => {
    expect(verifyOnSwitchWebhook(bytes(body), sig, "test_key")).toBe(true);
    const reserialised = JSON.stringify(JSON.parse(body));
    expect(reserialised).not.toBe(body);
    expect(verifyOnSwitchWebhook(bytes(reserialised), sig, "test_key")).toBe(false);
  });

  it("rejects missing, malformed or wrong signature and wrong key", () => {
    expect(verifyOnSwitchWebhook(bytes(body), undefined, "test_key")).toBe(false);
    expect(verifyOnSwitchWebhook(bytes(body), "", "test_key")).toBe(false);
    expect(verifyOnSwitchWebhook(bytes(body), "zz".repeat(32), "test_key")).toBe(false);
    expect(verifyOnSwitchWebhook(bytes(body), sig.slice(2), "test_key")).toBe(false);
    expect(verifyOnSwitchWebhook(bytes(body), "0".repeat(64), "test_key")).toBe(false);
    expect(verifyOnSwitchWebhook(bytes(body), sig, "other_key")).toBe(false);
    expect(verifyOnSwitchWebhook(bytes(body), sig.toUpperCase(), "test_key")).toBe(true);
  });

  it("rejects an empty key", () => {
    const empty = createHmac("sha256", "").update(body).digest("hex");
    expect(verifyOnSwitchWebhook(bytes(body), empty, "")).toBe(false);
  });

  it("the stored signature really is HMAC-SHA256(test_key, bytes)", () => {
    expect(createHmac("sha256", "test_key").update(body).digest("hex")).toBe(sig);
  });

  it("RECEIVE webhook yields a deposit hint with lowercased hash", () => {
    const hints = onSwitchWebhookToHints(bytes(body));
    const hash = fxJson("webhook_receive.json").hash as string;
    expect(hints).toEqual([{ kind: "deposit", chain: "base", txHash: hash.toLowerCase() }]);
    const upper = JSON.stringify({ ...fxJson("webhook_receive.json"), hash: "0x" + hash.slice(2).toUpperCase() });
    expect(onSwitchWebhookToHints(bytes(upper))).toEqual(hints);
  });

  it("payment webhook yields payment_status with the reference", () => {
    const ref = fxJson("webhook_payment.json").reference;
    expect(onSwitchWebhookToHints(bytes(fx("webhook_payment.json")))).toEqual([{ kind: "payment_status", reference: ref }]);
  });

  it("returns [] for anything unrecognised and never throws", () => {
    const hostile: Array<Uint8Array | string> = [
      "", "not json", "null", "[]", "42", '"x"', "{}",
      '{"type":"send","asset":"base:usdc","hash":"0xabc"}',
      '{"type":"receive","asset":"solana:usdc","hash":"abc"}',
      '{"type":"receive","asset":"base:usdc"}',
      '{"type":"receive","asset":"base:usdc","hash":123}',
      '{"type":"receive","asset":"base:usdt","hash":"0x1"}',
      '{"type":"receive","asset":"base:usdc","hash":"0x1"}',
      `{"type":"receive","asset":"BASE:USDC","hash":"0x${"a".repeat(64)}"}`,
      `{"type":"receive","asset":"base:usdc:x","hash":"0x${"a".repeat(64)}"}`,
      `{"type":"receive","asset":"base:usdc","hash":"0x${"g".repeat(64)}"}`,
      `{"type":"receive","asset":"base:usdc","hash":"${"a".repeat(64)}"}`,
      '{"reference":5,"status":"COMPLETED"}',
      '{"__proto__":{"type":"receive"}}',
      new Uint8Array([0xff, 0xfe, 0x00]),
    ];
    for (const h of hostile) expect(onSwitchWebhookToHints(typeof h === "string" ? bytes(h) : h)).toEqual([]);
  });
});
