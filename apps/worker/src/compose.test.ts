import { deriveEvmAddress } from "@settle/adapter-evm";
import { provisionWallet } from "@settle/application";
import { loadEnv, type Env } from "@settle/config";
import { newId, ngn, usd } from "@settle/contracts";
import { createLogger } from "@settle/observability";
import { migrateFakes } from "@settle/persistence/fake-schema";
import { useTestDb } from "@settle/persistence/testing";
import { secretHandoff } from "@settle/ports";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { composeWorker } from "./compose.js";
import { TRANSFER_SEND_MAX_ATTEMPTS } from "./handlers/transferSend.js";
import { runOutboxOnce } from "./loops/outbox.js";
import { createMonitors } from "./loops/monitors.js";
import { createReconTick } from "./loops/recon.js";
import { HOSTS, providerFetch, SDN_LAST_MODIFIED } from "./testing/providerFetch.js";

// Every connection composeWorker opens goes through createDb: record the URLs it is handed.
const opened = vi.hoisted(() => ({ urls: [] as string[] }));
vi.mock("@settle/persistence", async (importOriginal) => {
  const m = await importOriginal<typeof import("@settle/persistence")>();
  return { ...m, createDb: (url: string, o?: { max?: number }) => (opened.urls.push(url), m.createDb(url, o)) };
});

const OWNER_URL = "postgres://owner:owner-secret@localhost:54329/never_used";
const APP_URL = "postgres://settle_app_login:app@localhost:54329/never_used";
const log = createLogger({ service: "worker", env: "ci", sink: () => {} });

// Synthetic credentials only; the escrow key pair is generated for this run.
const escrowKey = generateKeyPairSync("rsa", { modulusLength: 4096 }).publicKey;
const KEY_ID = `sha256:${createHash("sha256").update(escrowKey.export({ type: "spki", format: "der" })).digest("hex")}`;
const BASE: Record<string, string> = {
  NODE_ENV: "test",
  SETTLE_ENV: "ci",
  EMAIL_PROVIDER: "fake",
  SMS_PROVIDER: "fake",
  PROVIDERS: "fake",
  DATABASE_APP_URL: APP_URL,
  CODE_PEPPER: "p".repeat(32),
  WEB_ORIGIN: "http://localhost:3000",
  CHAIN_HOOK_SECRET: "chain-hook-secret-0123456789",
  PII_KEYS: `test:${Buffer.alloc(32, 1).toString("base64")}`,
  PII_KEY_CURRENT: "test",
  TRUST_PROXY: "true",
};
const REAL: Record<string, string> = {
  ...BASE,
  PROVIDERS: "real",
  ONSWITCH_BASE_URL: `https://${HOSTS.wallet}`,
  ONSWITCH_API_KEY: "live_synthetic_test_key",
  EVM_RPC_BASE: `https://${HOSTS.rpc}/v2/synthetic`,
  BASE_SCAN_MAX_BLOCKS: "500",
  PUBLIC_API_URL: "https://api.settle.test",
  BASE_START_BLOCK: "1000",
  OFFRAMP_FEE_RECIPIENT: "0x00000000000000000000000000000000000fee12",
  ESCROW_PUBLIC_KEY_PEM: Buffer.from(escrowKey.export({ type: "spki", format: "pem" }).toString()).toString("base64"),
  ESCROW_KEY_ID: KEY_ID,
  ALCHEMY_NOTIFY_TOKEN: "synthetic-notify-token",
  ALCHEMY_WEBHOOK_ID: "wh_synthetic",
  ALCHEMY_SIGNING_KEY: "synthetic-signing-key",
  EMAIL_PROVIDER: "zeptomail",
  EMAIL_FALLBACK: "ses",
  SMS_PROVIDER: "brevo",
  ZEPTOMAIL_TOKEN: "synthetic-zepto-token",
  ZEPTOMAIL_HOST: HOSTS.zepto,
  ZEPTOMAIL_FROM_EMAIL: "no-reply@settle.test",
  SES_ACCESS_KEY_ID: "AKIASYNTHETIC",
  SES_SECRET_ACCESS_KEY: "synthetic-secret",
  SES_FROM_EMAIL: "no-reply@settle.test",
  BREVO_API_KEY: "synthetic-brevo-key",
  NOT_ME_TOKEN_SECRET: "synthetic-not-me-token-secret-0123456789",
};
/** Synthetic identity provider keys: with both, identity checks and person screening are real. */
const KYC = { KYC_API_KEY: "synthetic-kyc-secret-key", KYC_APP_ID: "synthetic-kyc-app-id" };
const env = (src: Record<string, string>): Env => loadEnv(src);

/** Version 1 of every config kind, in effect since 1970. */
const SEED = [
  ["fee_schedule", '{"cashoutFeeBps": 80}'],
  ["limit_tiers", '{"tiers": {"1": {"dailyUsd": "200.00", "perTxUsd": "200.00", "inDailyUsd": "1000.00"}, "2": {"dailyUsd": "2000.00", "perTxUsd": "2000.00", "inDailyUsd": "10000.00"}, "3": {"dailyUsd": "10000.00", "perTxUsd": "10000.00", "inDailyUsd": "50000.00"}}}'],
  ["risk_settings", '{"driftToleranceBps": 50, "quoteTtlSeconds": 60, "depositGraceSeconds": 1800, "fundingStaleSeconds": 120, "slowNoticeSeconds": 120, "minCashoutUsd": "1.00", "sendFeeBufferBps": 15000, "sendFeeMinUsd": "0.10", "minSendUsd": "1.00", "sendStaleSeconds": 120, "sendResolveSeconds": 86400, "withdrawCoolingOffSeconds": 86400, "recoveryHoldSeconds": 86400, "recoveryAttemptSeconds": 1800, "notMeTokenTtlSeconds": 2592000, "bvnMinConfidence": 90, "sanctionsMinAddresses": 1000, "sanctionsMaxDropPct": 20}'],
  ["feature_flags", '{"payoutsPaused": false, "offrampFromAccount": false, "sendsPaused": false, "withdrawalsEnabled": false, "tier2Enabled": true, "tier3Enabled": false, "recoveryEnabled": true, "tier2RequiresBvn": true}'],
] as const;

const t = useTestDb();
// Nothing in this file may reach the network: only the injected fetch answers.
beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.reject(new Error("real network access in a compose test")));
});
afterAll(() => {
  vi.unstubAllGlobals();
});

describe("composeWorker with PROVIDERS=real", () => {
  it("composes with PROVIDERS=real and every capability is the real adapter", async () => {
    const key = `0x${randomBytes(32).toString("hex")}`;
    const address = deriveEvmAddress(key);
    const p = providerFetch({ wallet: { id: `w${randomBytes(8).toString("hex")}`, key, address }, head: 1_000_000n });
    const { deps, close } = await composeWorker(env({ ...REAL, WEB_ORIGIN: "https://app.settle.test", SITE_ORIGIN: "https://settle.test" }), { db: t.db, log, fetch: p.fetch });
    try {
      expect(deps.wallet.manifest.provider).toBe("onswitch");
      expect(deps.payable).toEqual([{ chain: "base", asset: "USDC" }]);

      // Wallet + vault: a real provisioning run creates the provider wallet with our callback url and
      // seals the key into escrow under the configured key id.
      const userId = newId();
      await deps.uow.run(async (r) => {
        await r.accounts.insertUser({ id: userId, username: `u${userId.slice(-8)}`, displayName: "Ada", now: new Date() });
      });
      expect(await provisionWallet(deps, userId)).toBe("ready");
      const create = p.calls.find((c) => c.host === HOSTS.wallet && c.path === "/wallet/create");
      expect(JSON.parse(create?.body ?? "{}")).toEqual({ name: `settle-${userId}`, callback_url: "https://api.settle.test/v1/hooks/onswitch" });
      const [held] = await t.owner<{ key_id: string; evm_address: string }[]>`
        select key_id, evm_address from escrow.keys where evm_address = ${address}`;
      expect(held).toEqual({ key_id: KEY_ID, evm_address: address });

      // The vault is the escrow vault, not a fake: a key that does not control the address is refused.
      const other = `0x${randomBytes(32).toString("hex")}`;
      expect(await deps.vault.escrow(`wallet:x:${address}`, secretHandoff(other), { evmAddress: address })).toMatchObject({
        kind: "rejected",
        code: "ESCROW_KEY_MISMATCH",
      });

      // Observer: the EVM RPC at EVM_RPC_BASE, and one call scans at most BASE_SCAN_MAX_BLOCKS.
      const scan = await deps.observer.transfersTo("base", [address], 1n);
      expect(scan).toMatchObject({ kind: "ok", value: { transfers: [], scannedTo: 500n } });
      expect(p.calls.filter((c) => c.host === HOSTS.rpc).every((c) => c.path === "/v2/synthetic")).toBe(true);

      // Watcher: the indexer, with the notify token; Base only.
      expect((await deps.watcher.watch("base", [address])).kind).toBe("ok");
      const watch = p.calls.find((c) => c.host === HOSTS.indexer);
      expect(watch?.method).toBe("PATCH");
      expect(watch?.headers.get("x-alchemy-token")).toBe(REAL["ALCHEMY_NOTIFY_TOKEN"]);
      expect(JSON.parse(watch?.body ?? "{}")).toMatchObject({ webhook_id: REAL["ALCHEMY_WEBHOOK_ID"], addresses_to_add: [address] });

      // Notifier: email to the primary sender, sms to the sms sender.
      const msg = { template: "payment_received" as const, data: { payer: "Bola", amount: "$5.00" } };
      expect((await deps.notifier.send({ ...msg, channel: "email", to: "ada@example.com" })).kind).toBe("ok");
      expect((await deps.notifier.send({ template: "recovery_complete", data: {}, channel: "sms", to: "+2348000000000" })).kind).toBe("ok");
      expect(p.calls.filter((c) => c.host === HOSTS.zepto || c.host === HOSTS.brevo).map((c) => `${c.host} ${c.path}`)).toEqual([
        `${HOSTS.zepto} /v1.1/email`,
        `${HOSTS.brevo} /v3/transactionalSMS/sms`,
      ]);

      // The message's links come from this deployment's addresses: WEB_ORIGIN the app, SITE_ORIGIN the site.
      expect((await deps.notifier.send({ template: "contact_changed", data: { token: "TKN" }, channel: "email", to: "ada@example.com" })).kind).toBe("ok");
      const mail = p.calls.filter((c) => c.host === HOSTS.zepto).at(-1)?.body ?? "";
      expect(mail).toContain("https://app.settle.test/not-me?t=TKN");
      expect(mail).toContain("https://settle.test/m/settle.png");
    } finally {
      await close();
    }
  });

  it("the real-mode composition root screens addresses against the sanctions list", async () => {
    const { deps, close } = await composeWorker(env(REAL), { db: t.db, log });
    try {
      // Nothing loaded yet: every address check fails closed.
      expect(deps.screening.manifest.provider).toBe("sanctions-list");
      expect(await deps.screening.screenAddress({ chain: "base", address: `0x${"ab".repeat(20)}` })).toEqual({ kind: "unknown", evidence: "sanctions list empty" });
    } finally {
      await close();
    }
  });

  it("fails closed when real-provider config is missing, even if loadEnv was bypassed", async () => {
    const e = env(REAL);
    for (const broken of [{ escrow: undefined }, { onswitchApiKey: undefined }, { evmRpcBase: undefined }, { alchemy: undefined }]) {
      await expect(composeWorker({ ...e, ...broken }, { db: t.db, log }), JSON.stringify(Object.keys(broken))).rejects.toThrow(/PROVIDERS=real/);
    }
  });

  it("the deploy overrides' PUBLIC_API_URL, through loadEnv, registers https://{host}/api/v1/hooks/onswitch (Caddy's api route)", async () => {
    const deployDir = resolve(import.meta.dirname, "../../../deploy");
    for (const [name, hostVar] of [["staging", "STAGING_HOST"], ["production", "PROD_HOST"]] as const) {
      const host = `${name}.settle.test`;
      const override = parse(readFileSync(resolve(deployDir, `compose.${name}.yml`), "utf8")) as {
        services: Record<string, { environment: Record<string, string> }>;
      };
      // Compose interpolation of ${HOST} and ${HOST:?message}.
      const interpolate = (v: string): string => v.replace(new RegExp(`\\$\\{${hostVar}(:\\?[^}]*)?\\}`, "g"), host);
      const fromCompose = Object.fromEntries(
        ["PUBLIC_API_URL", "WEB_ORIGIN", "SETTLE_ENV", "TRUST_PROXY"].map((k) => [k, interpolate(String(override.services["worker"]?.environment[k]))]),
      );
      const key = `0x${randomBytes(32).toString("hex")}`;
      const p = providerFetch({ wallet: { id: `w${randomBytes(8).toString("hex")}`, key, address: deriveEvmAddress(key) }, head: 1_000_000n });
      const e = env({ ...REAL, ...fromCompose, NODE_ENV: "production", ONSWITCH_STAGING_ACCOUNT: "true" });
      const { deps, close } = await composeWorker(e, { db: t.db, log, fetch: p.fetch });
      try {
        const userId = newId();
        await deps.uow.run((r) => r.accounts.insertUser({ id: userId, username: `u${userId.slice(-8)}`, displayName: "Ada", now: new Date() }));
        expect(await provisionWallet(deps, userId), name).toBe("ready");
        const create = p.calls.find((c) => c.host === HOSTS.wallet && c.path === "/wallet/create");
        expect(JSON.parse(create?.body ?? "{}").callback_url, name).toBe(`https://${host}/api/v1/hooks/onswitch`);
      } finally {
        await close();
      }
    }
  });

  it("refuses a missing or loopback PUBLIC_API_URL, fake senders with real providers, and fake or none senders on production", async () => {
    const e = env(REAL);
    for (const publicApiUrl of ["", "http://localhost:4000", "http://127.0.0.1:4000", "http://localhost:4000/api"]) {
      await expect(composeWorker({ ...e, publicApiUrl }, { db: t.db, log }), publicApiUrl).rejects.toThrow(/PUBLIC_API_URL/);
    }
    await expect(composeWorker({ ...e, email: { primary: "fake", fallback: "none" } }, { db: t.db, log })).rejects.toThrow(/EMAIL_PROVIDER=fake/);
    await expect(composeWorker({ ...e, sms: "fake" }, { db: t.db, log })).rejects.toThrow(/SMS_PROVIDER=fake/);
    const prod = env({ ...REAL, SETTLE_ENV: "production", NODE_ENV: "production" });
    for (const v of ["fake", "none"] as const) {
      await expect(composeWorker({ ...prod, email: { primary: v, fallback: "ses" } }, { db: t.db, log }), `email ${v}`).rejects.toThrow(/EMAIL_PROVIDER/);
      await expect(composeWorker({ ...prod, sms: v }, { db: t.db, log }), `sms ${v}`).rejects.toThrow(/SMS_PROVIDER/);
    }
  });

  it("EMAIL_FALLBACK equal to EMAIL_PROVIDER never reaches the router, even if loadEnv was bypassed", async () => {
    await expect(composeWorker({ ...env(REAL), email: { primary: "ses", fallback: "ses" } }, { db: t.db, log })).rejects.toThrow(/EMAIL_FALLBACK/);
  });

  it("SETTLE_ENV=production refuses PROVIDERS=fake at compose, even if loadEnv was bypassed", async () => {
    const prod = env({ ...REAL, SETTLE_ENV: "production", NODE_ENV: "production" });
    await expect(composeWorker({ ...prod, providers: "fake" }, { db: t.db, log })).rejects.toThrow(/PROVIDERS=fake/);
  });

  it("SETTLE_ENV=production refuses a missing or short NOT_ME_TOKEN_SECRET at compose, even if loadEnv was bypassed", async () => {
    const prod = env({ ...REAL, SETTLE_ENV: "production", NODE_ENV: "production" });
    for (const notMeTokenSecret of [undefined, "", "x".repeat(31)]) {
      await expect(composeWorker({ ...prod, notMeTokenSecret }, { db: t.db, log })).rejects.toThrow(/NOT_ME_TOKEN_SECRET/);
    }
  });
});

describe("the shared not-me secret (M4)", () => {
  it("refuses to start when NOT_ME_TOKEN_SECRET differs from the one the api started with", async () => {
    const p = providerFetch({ head: 1_000_000n });
    const first = await composeWorker(env(REAL), { db: t.db, log, fetch: p.fetch });
    await first.close();
    const [row] = await t.owner<{ n: number }[]>`select count(*)::int as n from secret_fingerprints where name = 'not_me_token'`;
    expect(row?.n).toBe(1);
    const other = "another-not-me-token-secret-0123456789";
    const err = await composeWorker(env({ ...REAL, NOT_ME_TOKEN_SECRET: other }), { db: t.db, log, fetch: p.fetch }).then(
      (c) => c.close(),
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/NOT_ME_TOKEN_SECRET differs/);
    expect((err as Error).message).not.toContain(other);
  });
});

describe("composeWorker offramp and transfer wiring", () => {
  beforeAll(async () => {
    await migrateFakes(t.ownerUrl);
  });

  it("wires the OnSwitch offramp and wallet.transfer with PROVIDERS=real, the fakes otherwise", async () => {
    const real = await composeWorker(env(REAL), { db: t.db, log, fetch: providerFetch().fetch });
    try {
      expect(real.deps.offramp.manifest.provider).toBe("onswitch");
      expect(real.deps.wallet.manifest.provider).toBe("onswitch");
      expect(typeof real.deps.wallet.transfer).toBe("function");
      expect(real.deps.feeRecipient).toBe(REAL["OFFRAMP_FEE_RECIPIENT"]);
    } finally {
      await real.close();
    }
    const fake = await composeWorker(env(BASE), { db: t.db, log, fetch: providerFetch().fetch });
    try {
      expect(fake.deps.offramp.manifest.provider).toBe("fake");
      expect(fake.deps.wallet.manifest.provider).toBe("fake");
      expect(fake.deps.feeRecipient).toBe("0x000000000000000000000000000000000000fee1");
    } finally {
      await fake.close();
    }
  });

  it("compose wires transfer.send with maxAttempts 1", async () => {
    expect(TRANSFER_SEND_MAX_ATTEMPTS).toBe(1);
    const { deps, close } = await composeWorker(env(REAL), { db: t.db, log, fetch: providerFetch().fetch });
    try {
      // The route is registered (an unknown topic would say so) and one failure is final: no second attempt.
      await deps.uow.run((r) => r.outbox.enqueue({ topic: "transfer.send", key: "compose-test", payload: {} }));
      expect(await runOutboxOnce(deps)).toBe(1);
      const [row] = await t.owner<{ status: string; attempts: number; last_error: string }[]>`
        select status, attempts, last_error from outbox where topic = 'transfer.send' and key = 'compose-test'`;
      expect(row).toMatchObject({ status: "dead", attempts: 1, last_error: "malformed transfer.send payload" });
    } finally {
      await close();
    }
  });

  it("SETTLE_ENV=production refuses the fake offramp, even if loadEnv was bypassed", async () => {
    const prod = env({ ...REAL, SETTLE_ENV: "production", NODE_ENV: "production" });
    await expect(composeWorker({ ...prod, providers: "fake" }, { db: t.db, log })).rejects.toThrow(/PROVIDERS=fake/);
    await expect(composeWorker({ ...prod, offrampFeeRecipient: "0x000000000000000000000000000000000000fee1" }, { db: t.db, log })).rejects.toThrow(/OFFRAMP_FEE_RECIPIENT/);
  });
});

describe("composeWorker kyc wiring", () => {
  beforeAll(async () => {
    await migrateFakes(t.ownerUrl);
  });

  it("the worker composes kyc for fake and real providers", async () => {
    const fake = await composeWorker(env(BASE), { db: t.db, log, fetch: providerFetch().fetch });
    try {
      expect(fake.deps.kyc.manifest.provider).toBe("fake");
      // The fake's document checks live in the fake store the api's fake writes to.
      expect(await fake.deps.kyc.submitDocument({ ref: "compose-kyc", front: new Uint8Array([0xff, 0xd8, 0xff]), selfie: new Uint8Array([0xff, 0xd8, 0xff]) })).toEqual({ kind: "ok", value: { providerRef: "doc_compose-kyc" } });
      expect(await fake.deps.kyc.documentResult("doc_compose-kyc")).toEqual({ kind: "ok", value: { status: "pending", name: null } });
      expect(fake.deps.screening.manifest.provider).toBe("fake");
    } finally {
      await fake.close();
    }
    const real = await composeWorker(env(REAL), { db: t.db, log, fetch: providerFetch().fetch });
    try {
      expect(real.deps.kyc.manifest.provider).toBe("unconfigured");
      expect((await real.deps.kyc.documentResult("doc_anything")).kind).toBe("unknown");
      // Person screening fails closed too: a document is never approved without an answer.
      expect((await real.deps.screening.screenPerson({ name: { first: "Ada", middle: null, last: "Okafor" }, dob: null, country: "NG" })).kind).toBe("unknown");
    } finally {
      await real.close();
    }
  });

  it("with the kyc keys, kyc and person screening come from the identity provider, and screenAddress still comes from the sanctions list", async () => {
    const p = providerFetch();
    const real = await composeWorker(env({ ...REAL, ...KYC }), { db: t.db, log, fetch: p.fetch });
    try {
      expect(real.deps.kyc.manifest).toEqual({ provider: "dojah", idKinds: ["nin"], confirmKinds: ["bvn"], documents: true, documentNames: false });
      // The api mints the document reference; the worker reads the verdict back from it, with no vendor call.
      expect(await real.deps.kyc.documentResult("doc_0192f0a0-0000-7000-8000-00000000d0c1:review")).toEqual({ kind: "ok", value: { status: "review", name: null } });
      expect(await real.deps.screening.screenPerson({ name: { first: "Ada", middle: null, last: "Okafor" }, dob: null, country: "NG" })).toEqual({ kind: "ok", value: { result: "clear" } });
      expect(real.deps.screening.manifest.provider).toBe("sanctions-list");
      expect(await real.deps.screening.screenAddress({ chain: "base", address: `0x${"ab".repeat(20)}` })).toEqual({ kind: "unknown", evidence: "sanctions list empty" });
      const kyc = p.calls.filter((c) => c.host === HOSTS.kyc);
      expect(kyc.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/v2/aml/screening"]);
      expect([kyc[0]?.headers.get("authorization"), kyc[0]?.headers.get("appid")]).toEqual([KYC.KYC_API_KEY, KYC.KYC_APP_ID]);
    } finally {
      await real.close();
    }
  });

  it("without both kyc keys, identity checks stay unconfigured and one boot line says so, with no key value", async () => {
    for (const keys of [{}, { KYC_API_KEY: KYC.KYC_API_KEY }, { KYC_APP_ID: KYC.KYC_APP_ID }]) {
      const lines: string[] = [];
      const captured = createLogger({ service: "worker", env: "ci", sink: (l) => lines.push(l) });
      const real = await composeWorker(env({ ...REAL, ...keys }), { db: t.db, log: captured, fetch: providerFetch().fetch });
      try {
        expect(real.deps.kyc.manifest.provider).toBe("unconfigured");
        expect(lines.filter((l) => JSON.parse(l).event === "kyc.unconfigured"), JSON.stringify(keys)).toHaveLength(1);
        expect(lines.join("\n")).not.toContain(KYC.KYC_API_KEY);
        expect(lines.join("\n")).not.toContain(KYC.KYC_APP_ID);
      } finally {
        await real.close();
      }
    }
    const lines: string[] = [];
    const real = await composeWorker(env({ ...REAL, ...KYC }), { db: t.db, log: createLogger({ service: "worker", env: "ci", sink: (l) => lines.push(l) }), fetch: providerFetch().fetch });
    await real.close();
    expect(lines.filter((l) => JSON.parse(l).event === "kyc.unconfigured")).toEqual([]);
  });
});

describe("composeWorker sanctions wiring", () => {
  beforeAll(async () => {
    await migrateFakes(t.ownerUrl);
  });

  it("the worker composes the sanctions source for fake and real providers", async () => {
    const fake = await composeWorker(env(BASE), { db: t.db, log, fetch: providerFetch().fetch });
    try {
      expect(fake.deps.sanctionsSource.manifest.provider).toBe("fake");
      expect(await fake.deps.sanctionsSource.fetchList({ since: null })).toMatchObject({ kind: "ok", value: { changed: true, version: { lastModified: "fake-1" } } });
      // Fake mode keeps the fake screening, so e2e block and unblock still work.
      expect(fake.deps.screening.manifest.provider).toBe("fake");
    } finally {
      await fake.close();
    }
    const p = providerFetch();
    const real = await composeWorker(env(REAL), { db: t.db, log, fetch: p.fetch });
    try {
      expect(real.deps.sanctionsSource.manifest.provider).toBe("ofac");
      const r = await real.deps.sanctionsSource.fetchList({ since: null });
      if (r.kind !== "ok" || !r.value.changed) throw new Error(`expected the fixture list, got ${JSON.stringify(r)}`);
      expect(r.value.entries).toHaveLength(16);
      expect(r.value.version).toEqual({ lastModified: SDN_LAST_MODIFIED, digest: null, publishDate: "12/07/2026" });
      // The injected fetch is the one the real source called: a HEAD, then the download, both with our User-Agent.
      const calls = p.calls.filter((c) => c.host === HOSTS.sanctions);
      expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["HEAD /api/PublicationPreview/exports/SDN.XML", "GET /api/PublicationPreview/exports/SDN.XML"]);
      expect(calls.every((c) => c.headers.get("user-agent") === "SettleSanctionsSync/1.0")).toBe(true);
    } finally {
      await real.close();
    }
  });
});

describe("composeWorker connections", () => {
  it("never connects as the owner", async () => {
    for (const src of [BASE, REAL]) {
      opened.urls.length = 0;
      // No not-me secret: its boot check would query APP_URL, which is never a real database here.
      const { close } = await composeWorker({ ...env(src), databaseUrl: OWNER_URL, notMeTokenSecret: undefined }, { log, fetch: providerFetch().fetch });
      await close();
      expect(opened.urls).toEqual([APP_URL]);
    }
  });
});

describe("composeWorker feature-flag overlay", () => {
  beforeAll(async () => {
    await migrateFakes(t.ownerUrl);
  });
  const paused = async (u: { run: (fn: (r: import("@settle/ports").Repos) => Promise<unknown>) => Promise<unknown> }) =>
    ((await u.run((r) => r.config.effective("feature_flags", new Date()))) as { value: { payoutsPaused: boolean } }).value.payoutsPaused;

  it("only the fake composition reads the overlay; the real one reads config_versions alone", async () => {
    for (const [kind, value] of SEED) {
      await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason) values (${kind}, 1, ${value}::jsonb, '1970-01-01', 'seed', 'seed')`;
    }
    await t.owner`insert into fake.kv (ns, key, value) values ('config-overlay', 'feature_flags', '{"payoutsPaused": true}'::jsonb)`;
    try {
      const fake = await composeWorker(env(BASE), { log, db: t.db, fetch: providerFetch().fetch });
      expect(await paused(fake.deps.uow)).toBe(true);
      const real = await composeWorker(env(REAL), { log, db: t.db, fetch: providerFetch().fetch });
      expect(await paused(real.deps.uow)).toBe(false);
      expect(await t.owner`select 1 from config_versions where kind = 'feature_flags'`).toHaveLength(1);
    } finally {
      // The fake store is not truncated between tests.
      await t.owner`delete from fake.kv where ns = 'config-overlay' and key = 'feature_flags'`;
    }
  });
});

describe("composeWorker alerting", () => {
  beforeAll(async () => {
    await migrateFakes(t.ownerUrl);
  });
  it("the worker composes its logger through alertingLogger", async () => {
    const messages: string[] = [];
    const reporter = { capture: () => {}, message: (event: string) => void messages.push(event) };
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const worker = await composeWorker(env({ ...BASE }), { db: t.db, reporter });
      try {
        worker.deps.log.error("kyc.bvn_not_found_spike", { notFound: 5, answered: 8 });
        worker.deps.log.error("not.an.alert", {});
        expect(messages).toEqual(["kyc.bvn_not_found_spike"]);
        // The deps hold the same reporter: one Sentry client, an alert is sent once.
        expect(worker.deps.reporter).toBe(reporter);
      } finally {
        await worker.close();
      }
    } finally {
      out.mockRestore();
    }
  });
});

describe("composeWorker recon and monitors", () => {
  /** A completed payout of $50.00 that turned terminal 20 minutes ago: due for the provider check (D2.5). */
  async function completedPayout(deps: Awaited<ReturnType<typeof composeWorker>>["deps"], userId: string): Promise<string> {
    const now = new Date();
    const payoutId = newId();
    const quoteId = newId();
    await deps.uow.run((r) =>
      r.accounts.insertBankAccount({ userId, bankCode: "058", accountNumber: "0123456789", accountName: "ADA OKONKWO", verified: true, now }),
    );
    const [bank] = await t.owner<{ id: string }[]>`select id from bank_accounts where user_id = ${userId}`;
    if (!bank) throw new Error("no bank account");
    const versions = { feeVersion: 1, riskVersion: 1, limitsVersion: 1 };
    await deps.uow.run(async (r) => {
      await r.payouts.insertQuote({
        id: quoteId, userId, bankAccountId: bank.id, amountUsd: usd(50_000_000n), feeBps: 80, feeUsd: usd(400_000n), providerRate: "1416.74",
        effectiveRate: "1416.74", ngnGrossKobo: ngn(7_025_370n), feeNgnKobo: ngn(0n), ngnNetKobo: ngn(7_025_370n),
        expiresAt: new Date(now.getTime() + 60_000), providerExpiresAt: new Date(now.getTime() + 60_000), createdAt: now, ...versions,
      });
      await r.payouts.insert({
        id: payoutId, userId, serial: `STL-${randomBytes(4).toString("hex").toUpperCase()}`, quoteId, bankAccountId: bank.id, bankLabel: "GTBank 6789",
        amountUsd: usd(50_000_000n), feeUsd: usd(400_000n), feeBps: 80, ngnNetKobo: ngn(7_025_370n), effectiveRate: "1416.74",
        fundingMode: "deposit_address", createdAt: now, ...versions,
      });
    });
    await t.owner`update payouts set state = 'completed', updated_at = ${new Date(now.getTime() - 20 * 60_000)} where id = ${payoutId}`;
    return payoutId;
  }

  it("the worker composes the recon and monitors loops with the real observer and offramp in real mode", async () => {
    for (const [kind, value] of SEED) {
      await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason) values (${kind}, 1, ${value}::jsonb, '1970-01-01', 'seed', 'seed')`;
    }
    const key = `0x${randomBytes(32).toString("hex")}`;
    const address = deriveEvmAddress(key);
    const p = providerFetch({ wallet: { id: `w${randomBytes(8).toString("hex")}`, key, address }, head: 1_000_000n });
    const { deps, close } = await composeWorker(env(REAL), { db: t.db, log, fetch: p.fetch });
    try {
      const userId = newId();
      await deps.uow.run(async (r) => {
        await r.accounts.insertUser({ id: userId, username: `u${userId.slice(-8)}`, displayName: "Ada", now: new Date() });
      });
      expect(await provisionWallet(deps, userId)).toBe("ready");
      const payoutId = await completedPayout(deps, userId);
      p.calls.length = 0;

      // The recon loop's first tick starts a scheduled run over the composed deps.
      expect(await createReconTick(deps)()).toBe(true);
      const runs = await t.owner<{ status: string; trigger: string }[]>`select status, trigger from recon_runs`;
      // Every wallet and the fee wallet were read: the run is complete, not partial.
      expect(runs).toEqual([{ status: "completed", trigger: "scheduled" }]);

      // Balances came from the EVM RPC: one batch of balanceOf calls, for the user's wallet and the fee wallet.
      const balanceReads = p.calls
        .filter((c) => c.host === HOSTS.rpc)
        .flatMap((c) => [JSON.parse(c.body) as unknown].flat() as Array<{ method: string; params: Array<{ data?: string }> }>)
        .filter((r) => r.method === "eth_call")
        .map((r) => r.params[0]?.data ?? "");
      const word = (a: string) => a.toLowerCase().slice(2).padStart(64, "0");
      expect(balanceReads.some((d) => d.endsWith(word(address)))).toBe(true);
      expect(balanceReads.some((d) => d.endsWith(word(REAL["OFFRAMP_FEE_RECIPIENT"] ?? "")))).toBe(true);

      // The payout was checked against the offramp provider's status, which matched: checked once, no case.
      expect(p.calls.some((c) => c.host === HOSTS.wallet && c.path === "/payment/status")).toBe(true);
      const [checked] = await t.owner<{ recon_checked_at: Date | null }[]>`select recon_checked_at from payouts where id = ${payoutId}`;
      expect(checked?.recon_checked_at).not.toBeNull();
      expect(await t.owner`select 1 from recon_cases`).toHaveLength(0);

      // The monitors pass runs over the same composed deps.
      expect(await createMonitors(deps)()).toBe(true);
    } finally {
      await close();
    }
  });
});
