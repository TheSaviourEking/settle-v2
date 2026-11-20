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
  if (url.pathname === "/wallets") return json({ success: true, message: "ok", data: { data: [] } });
  if (url.pathname === "/wallet/create") return json(fx("wallet_create.json"));
  if (/^\/wallet\/[^/]+\/balance$/.test(url.pathname)) return json(fx("balance.json"));
  if (url.pathname === "/wallet/fee") return json(fx("wallet-fee.json"));
  return json({ success: false, message: "nope" }, 404);
};

const CALLBACK = "https://api.settle.test/v1/hooks/onswitch";
const make = (h: Handler = routes, extra: { logger?: Logger } = {}) => {
  const f = fakeFetch(h);
  const os = createOnSwitch({
    baseUrl: "https://api.onswitch.xyz",
    apiKey: "sk_live_SECRETKEY",
    callbackUrl: CALLBACK,
    fetch: f.fetch,
    ...extra,
  });
  return { ...os, calls: f.calls };
};

/** A stateful OnSwitch: wallets created through it are listed by name and exportable afterwards. */
function statefulRoutes(): Handler {
  const wallets: Array<{ id: string; name: string; address: Record<string, string>; private_key: string }> = [];
  const src = fxJson("wallet_create.json").data;
  return (url, init) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
    if (url.pathname === "/wallets") {
      const name = url.searchParams.get("name");
      const found = wallets.filter((w) => w.name === name).map(({ id, name, address }) => ({ id, name, address }));
      return json({ success: true, message: "ok", data: { data: found } });
    }
    if (url.pathname === "/wallet/create") {
      const w = { ...src, id: `${src.id.slice(0, 20)}${String(wallets.length).padStart(4, "0")}`, name: body.name };
      wallets.push(w);
      return json({ success: true, message: "Wallet created successfully", data: w });
    }
    if (url.pathname === "/wallet/export") {
      const w = wallets.find((x) => x.id === body.wallet_id);
      return w ? json({ success: true, message: "ok", data: { private_key: w.private_key } }) : json({ success: false, message: "not found" }, 404);
    }
    return routes(url, init);
  };
}

describeBankDirectoryConformance("onswitch (fixtures)", () => make().banks, {
  knownAccount: () => ({ bankCode: "000013", accountNumber: KNOWN.account_number, accountName: KNOWN.account_name }),
  unresolvableAccount: () => BAD_ACCT,
  unknownAccount: () => UNKNOWN_ACCT,
});
describeWalletProviderConformance("onswitch (fixtures)", () => make().wallet);
describeWalletProviderConformance("onswitch (stateful fake server)", () => make(statefulRoutes()).wallet);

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
    const denyCreate: Handler = (url, init) =>
      url.pathname === "/wallet/create" ? json({ success: false, message: "denied" }) : routes(url, init);
    const r2 = await make(denyCreate).wallet.createAccount({ userId: "u", label: "x" });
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
    const os = createOnSwitch({ baseUrl: "https://x.test", apiKey: "k", callbackUrl: CALLBACK, fetch: f.fetch, timeoutMs: 20 });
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
      callbackUrl: CALLBACK,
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
    expect(calls.map((c) => `${c.init.method} ${c.url.pathname}`)).toEqual(["GET /wallets", "POST /wallet/create"]);
    expect(JSON.parse(calls[1]?.init.body as string)).toEqual({ name: "Wallet for u1", callback_url: CALLBACK });
    expect(r.value.providerAccountId).toBe(src.id);
    expect(r.value.addresses.map((a) => a.chain).sort()).toEqual(["base", "bsc", "ethereum", "solana"]);
    expect(r.value.addresses.find((a) => a.chain === "solana")?.address).toBe(src.address.SOLANA);
    const evm = r.value.addresses.find((a) => a.chain === "base");
    expect(evm?.address).toBe(src.address.BASE.toLowerCase());
    expect(src.address.BASE).not.toBe(evm?.address); // fixture really is mixed case
    expect(r.value.key?.reveal()).toBe(src.private_key);
    expect(JSON.stringify(r.value)).not.toContain(src.private_key);
  });

  const LABEL = "settle-0192f0a0-0000-7000-8000-000000000001";
  const listed = fxJson("wallets_list.json");
  const exported = fxJson("wallet_export.json");
  const listedWallet = listed.data.data[0];
  /** Routes for an account that already holds one wallet named LABEL (a create that timed out). */
  const adoptRoutes = (over: Partial<Record<"list" | "get" | "export", () => Response>> = {}): Handler => (url) => {
    if (url.pathname === "/wallets") return over.list?.() ?? json(listed);
    if (url.pathname === `/wallet/${listedWallet.id}`) return over.get?.() ?? json(fx("wallet_get.json"));
    if (url.pathname === "/wallet/export") return over.export?.() ?? json(exported);
    if (url.pathname === "/wallet/create") return json(fx("wallet_create.json"));
    return json({ success: false, message: "nope" }, 404);
  };
  const methods = (calls: Array<{ url: URL; init: RequestInit }>) => calls.map((c) => `${c.init.method} ${c.url.pathname}`);

  it("adopts an existing wallet by name after a timed-out create", async () => {
    const { wallet, calls } = make(adoptRoutes());
    const r = await wallet.createAccount({ userId: "u1", label: LABEL });
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(methods(calls)).toEqual(["GET /wallets", "POST /wallet/export"]);
    expect(calls[0]?.url.searchParams.get("name")).toBe(LABEL);
    expect(JSON.parse(calls[1]?.init.body as string)).toEqual({ wallet_id: listedWallet.id });
    expect(r.value.providerAccountId).toBe(listedWallet.id);
    expect(r.value.addresses.find((a) => a.chain === "base")?.address).toBe(listedWallet.address.BASE.toLowerCase());
    expect(r.value.addresses.find((a) => a.chain === "solana")?.address).toBe(listedWallet.address.SOLANA);
    expect(r.value.key?.reveal()).toBe(exported.data.private_key);
    expect(JSON.stringify(r.value)).not.toContain(exported.data.private_key);
  });

  it("reads the adopted wallet's addresses from GET /wallet/{id} when the list omits them", async () => {
    const bare = { ...listedWallet, address: undefined };
    const { wallet, calls } = make(adoptRoutes({ list: () => json({ ...listed, data: { data: [bare] } }) }));
    const r = await wallet.createAccount({ userId: "u1", label: LABEL });
    expect(methods(calls)).toEqual(["GET /wallets", `GET /wallet/${listedWallet.id}`, "POST /wallet/export"]);
    expect(r.kind === "ok" && r.value.addresses.find((a) => a.chain === "base")?.address).toBe(
      listedWallet.address.BASE.toLowerCase(),
    );
  });

  it("accepts the list as a bare array, and matches the name exactly", async () => {
    const near = { ...listedWallet, id: "ffffffffffffffffffffffff", name: `${LABEL}0` };
    const { wallet, calls } = make(adoptRoutes({ list: () => json({ ...listed, data: [near, listedWallet] }) }));
    const r = await wallet.createAccount({ userId: "u1", label: LABEL });
    expect(r.kind === "ok" && r.value.providerAccountId).toBe(listedWallet.id);
    expect(methods(calls)).not.toContain("POST /wallet/create");
  });

  it("two wallets with the label is rejected, never auto-picked", async () => {
    const twin = { ...listedWallet, id: "ffffffffffffffffffffffff" };
    const { wallet, calls } = make(adoptRoutes({ list: () => json({ ...listed, data: { data: [listedWallet, twin] } }) }));
    const r = await wallet.createAccount({ userId: "u1", label: LABEL });
    expect(r).toMatchObject({ kind: "rejected", code: "WALLET_DUPLICATE_NAME" });
    expect(r.kind === "rejected" && r.message).not.toMatch(/onswitch/i);
    expect(methods(calls)).toEqual(["GET /wallets"]);
  });

  it("a list that has more results than it returned, with no exact match, is unknown and never creates", async () => {
    const other = { ...listedWallet, id: "eeeeeeeeeeeeeeeeeeeeeeee", name: "settle-someone-else" };
    const pages: unknown[] = [
      { data: [other], page: 1, limit: 1, total: 2 },
      { data: [], page: 1, limit: 20, total: 3 },
      { data: [other], page: 1, limit: 1, pages: 2 },
      { data: [other], next_cursor: "abc" },
      { data: [other], next: "https://api.onswitch.xyz/wallets?page=2" },
      { data: [other], has_more: true },
    ];
    for (const data of pages) {
      const { wallet, calls } = make(adoptRoutes({ list: () => json({ ...listed, data }) }));
      const r = await wallet.createAccount({ userId: "u1", label: LABEL });
      expect(r.kind, JSON.stringify(data)).toBe("unknown");
      expect(methods(calls)).toEqual(["GET /wallets"]);
    }
  });

  it("a partial page logs page metadata only", async () => {
    const lines: Array<{ m: string; c: Record<string, unknown> | undefined }> = [];
    const logger: Logger = { info() {}, warn: (m, c) => void lines.push({ m, c }), error() {} };
    const other = { ...listedWallet, id: "eeeeeeeeeeeeeeeeeeeeeeee", name: "settle-someone-else" };
    const data = { data: [other], page: 1, limit: 1, total: 2, pages: 2, next_cursor: "cursor-secret" };
    await make(adoptRoutes({ list: () => json({ ...listed, data }) }), { logger }).wallet.createAccount({ userId: "u1", label: LABEL });
    expect(lines).toEqual([{ m: "onswitch.wallet_lookup_partial_page", c: { returned: 1, page: 1, total: 2, pages: 2, hasCursor: true } }]);
    expect(JSON.stringify(lines)).not.toContain(other.id);
    expect(JSON.stringify(lines)).not.toContain(LABEL);
  });

  it("a partial page that holds the exact match still adopts", async () => {
    const { wallet, calls } = make(adoptRoutes({ list: () => json({ ...listed, data: { data: [listedWallet], page: 1, limit: 1, total: 5, pages: 5 } }) }));
    const r = await wallet.createAccount({ userId: "u1", label: LABEL });
    expect(r.kind === "ok" && r.value.providerAccountId).toBe(listedWallet.id);
    expect(methods(calls)).not.toContain("POST /wallet/create");
  });

  it("a complete page with no match creates", async () => {
    const { wallet, calls } = make(adoptRoutes({ list: () => json({ ...listed, data: { data: [], page: 1, limit: 20, total: 0, pages: 0 } }) }));
    expect((await wallet.createAccount({ userId: "u1", label: LABEL })).kind).toBe("ok");
    expect(methods(calls)).toContain("POST /wallet/create");
  });

  it("adopting logs one info line carrying only the provider account id", async () => {
    const infos: Array<{ m: string; c: Record<string, unknown> | undefined }> = [];
    const logger: Logger = { info: (m, c) => void infos.push({ m, c }), warn() {}, error() {} };
    const r = await make(adoptRoutes(), { logger }).wallet.createAccount({ userId: "u1", label: LABEL });
    expect(r.kind).toBe("ok");
    const adopted = infos.filter((l) => l.m === "onswitch.wallet_adopted");
    expect(adopted).toEqual([{ m: "onswitch.wallet_adopted", c: { providerAccountId: listedWallet.id } }]);
  });

  it("fixtures carry no real callback url", () => {
    for (const n of ["wallet_create.json", "wallet_get.json", "wallets_list.json"]) {
      expect(fx(n), n).not.toContain("settleme.cash");
      expect(fx(n), n).toContain("https://hooks.example.test/v1/hooks/onswitch");
    }
  });

  it("a failed lookup is unknown and never creates", async () => {
    const failures: Array<() => Response> = [
      () => json({ success: false, message: "upstream" }, 503),
      () => json({ success: false, message: "bad request" }, 400),
      () => json({ success: false, message: "bad key" }, 401),
      () => json({ success: true, data: { data: [{ id: 5 }] } }),
      () => json("<html>"),
      () => { throw new TypeError("fetch failed"); },
    ];
    for (const list of failures) {
      const { wallet, calls } = make(adoptRoutes({ list }));
      const r = await wallet.createAccount({ userId: "u1", label: LABEL });
      expect(r.kind).toBe("unknown");
      expect(methods(calls)).toEqual(["GET /wallets"]);
    }
    const h: Handler = (url, init) =>
      url.pathname === "/wallets"
        ? new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "TimeoutError"))))
        : adoptRoutes()(url, init);
    const f = fakeFetch(h);
    const os = createOnSwitch({ baseUrl: "https://x.test", apiKey: "k", callbackUrl: CALLBACK, fetch: f.fetch, timeoutMs: 20 });
    expect((await os.wallet.createAccount({ userId: "u1", label: LABEL })).kind).toBe("unknown");
    expect(methods(f.calls)).toEqual(["GET /wallets"]);
  });

  it("a failed address read or export of an adopted wallet is not ok and never creates", async () => {
    for (const over of [
      { get: () => json({ success: false, message: "x" }, 502) },
      { export: () => json({ success: false, message: "x" }, 502) },
      { export: () => json({ success: true, data: { private_key: 7 } }) },
    ]) {
      const bare = { ...listedWallet, address: undefined };
      const { wallet, calls } = make(adoptRoutes({ list: () => json({ ...listed, data: { data: [bare] } }), ...over }));
      expect((await wallet.createAccount({ userId: "u1", label: LABEL })).kind).toBe("unknown");
      expect(methods(calls)).not.toContain("POST /wallet/create");
    }
  });

  it("create sends callback_url", async () => {
    const { wallet, calls } = make();
    await wallet.createAccount({ userId: "u1", label: LABEL });
    const create = calls.find((c) => c.url.pathname === "/wallet/create");
    expect(JSON.parse(create?.init.body as string)).toEqual({ name: LABEL, callback_url: CALLBACK });
  });

  it("export without private_key is WALLET_KEY_MISSING", async () => {
    for (const data of [{}, { id: listedWallet.id }, { private_key: "" }]) {
      const { wallet } = make(adoptRoutes({ export: () => json({ ...exported, data }) }));
      expect(await wallet.createAccount({ userId: "u1", label: LABEL })).toMatchObject({
        kind: "rejected",
        code: "WALLET_KEY_MISSING",
      });
    }
  });

  it("create without private_key is WALLET_KEY_MISSING", async () => {
    const noKey = { ...fxJson("wallet_create.json").data, private_key: undefined };
    const h: Handler = (url, init) =>
      url.pathname === "/wallet/create" ? json({ success: true, data: noKey }) : routes(url, init);
    expect(await make(h).wallet.createAccount({ userId: "u1", label: LABEL })).toMatchObject({
      kind: "rejected",
      code: "WALLET_KEY_MISSING",
    });
  });

  it("the label is URL-encoded in the query", async () => {
    const label = "settle-a&name=b c/d?e#f";
    const { wallet, calls } = make();
    await wallet.createAccount({ userId: "u1", label });
    expect(calls[0]?.url.pathname).toBe("/wallets");
    expect([...(calls[0]?.url.searchParams.entries() ?? [])]).toEqual([["name", label]]);
  });

  it("a repeated create for the same label adopts the first wallet instead of creating another", async () => {
    const { wallet, calls } = make(statefulRoutes());
    const a = await wallet.createAccount({ userId: "u1", label: LABEL });
    const b = await wallet.createAccount({ userId: "u1", label: LABEL });
    if (a.kind !== "ok" || b.kind !== "ok") throw new Error("expected ok");
    expect(b.value.providerAccountId).toBe(a.value.providerAccountId);
    expect(b.value.key?.reveal()).toBe(a.value.key?.reveal());
    expect(methods(calls).filter((m) => m === "POST /wallet/create")).toHaveLength(1);
  });

  it("manifest", () => {
    expect(make().wallet.manifest).toEqual({
      provider: "onswitch",
      receive: [{ chain: "base", assets: ["USDC"] }],
      createAccountRetrySafe: true,
      transferRetrySafe: false,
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
    // The adopt path: the key arrives from /wallet/export.
    const exportedKey = exported.data.private_key as string;
    const adopted = await make(adoptRoutes(), { logger }).wallet.createAccount({ userId: "u", label: LABEL });
    expect(adopted.kind).toBe("ok");
    const badExport = await make(
      adoptRoutes({ export: () => json({ success: false, message: `boom ${exportedKey}`, private_key: exportedKey }, 400) }),
      { logger },
    ).wallet.createAccount({ userId: "u", label: LABEL });
    expect(JSON.stringify(badExport)).not.toContain(exportedKey);
    expect(lines.join("\n") + JSON.stringify(adopted.kind === "ok" ? { ...adopted.value, key: undefined } : adopted)).not.toContain(exportedKey);
    // failure path echoing the key back in the body must not leak it either
    const bad = await make(() => json({ success: false, message: `boom ${key}`, private_key: key }, 500), { logger }).wallet.createAccount({ userId: "u", label: "l" });
    const badCreate = await make(
      (url, init) => (url.pathname === "/wallet/create" ? json({ success: false, message: `boom ${key}` }, 400) : routes(url, init)),
      { logger },
    ).wallet.createAccount({ userId: "u", label: "l" });
    expect(badCreate.kind).toBe("rejected");
    expect(JSON.stringify(badCreate)).not.toContain(key);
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
