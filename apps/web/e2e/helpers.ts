import { expect, test as base, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { createECDH, randomBytes } from "node:crypto";

// The e2e api trusts x-forwarded-for (TRUST_PROXY=true) and the Next rewrite passes the browser's
// header through untouched, so each test context gets its own address: the real per-IP limits stay
// on and tests never share a bucket. The random part keeps repeat runs (inside the one-hour limit
// window) from reusing the previous run's addresses.
/** Where the customer app is. Default: the local server; E2E_BASE_URL points the suite at a running stack (for example Caddy on https://app.localhost). */
export const BASE_URL = process.env["E2E_BASE_URL"] ?? "http://app.localhost:3000";
/** The public site: landing page, payment links, receipts. With E2E_BASE_URL set, E2E_SITE_URL names it. */
export const SITE_URL = process.env["E2E_SITE_URL"] ?? process.env["E2E_BASE_URL"] ?? "http://site.localhost:3000";
/** The console. Locally on plain localhost, which its passkeys are bound to (ADMIN_RP_ID in playwright.config.ts). */
export const ADMIN_URL = process.env["E2E_BASE_URL"] ?? "http://localhost:3000";
/** The e2e database, for the few tests that arrange or inspect state directly. */
export const E2E_DB_URL = process.env["E2E_DB_URL"] ?? "postgres://settle:settle@localhost:54329/settle_e2e";

const RUN = 1 + Math.floor(Math.random() * 254);
const WORKER = Number(process.env["TEST_PARALLEL_INDEX"] ?? 0) % 256;
let seq = 0;
export function nextIp(): string {
  seq += 1;
  return `10.${RUN}.${WORKER}.${seq % 256}`;
}
/** For contexts a test creates by hand (browser.newContext, playwright.request.newContext). */
export const ipHeaders = (): Record<string, string> => ({ "x-forwarded-for": nextIp() });

/** The test function every spec imports: each test's browser and request contexts carry their own address. */
export const test = base.extend({
  // Playwright requires the destructuring pattern here, even when empty.
  // eslint-disable-next-line no-empty-pattern
  extraHTTPHeaders: async ({}, use) => {
    await use(ipHeaders());
  },
});
export { expect };

/** Unique per call, so parallel tests and repeat runs never collide on contacts or usernames. */
export const unique = (): string => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
export const newContact = (): string => `ada+${unique()}@example.com`;
/** Usernames are 3-20 chars, lowercase, starting with a letter. */
export const newUsername = (): string => `u${unique()}`.slice(0, 20).replace(/[^a-z0-9]/g, "x");

/** The fake bank resolves exactly one account. */
export const BANK = { code: "058", name: "GTBank", account: "0123456789", holder: "ADA OKONKWO" };

/**
 * Reads the sign-in code the fake notifier "sent" (test-only route, through the web proxy).
 * Pass `not` (the previous code for this contact) to wait for a newly sent one.
 */
export async function lastCode(request: APIRequestContext, contact: string, not?: string): Promise<string> {
  let code = "";
  await expect(async () => {
    // A per-request timeout, so one request stalled behind a busy server is retried instead of spending the
    // whole budget (seen once under a loaded host).
    const res = await request.get(`/api/v1/_test/last-code?contact=${encodeURIComponent(contact)}`, { timeout: 1_500 });
    expect(res.ok()).toBe(true);
    code = ((await res.json()) as { code: string }).code;
    expect(code).not.toBe(not);
  }).toPass({ timeout: 10_000 });
  return code;
}

/**
 * A bank account number only this caller holds. The fake bank also knows every number from 0800000000 to
 * 0899999999, held by ADA OKONKWO like BANK.account, so a test that needs the only Settle account on a bank account
 * (account recovery finds the account by it) signs up with one of these.
 */
export const ownAccountNumber = (): string => `08${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;

/**
 * Creates an account straight through the API (no browser), for tests that start from "already signed up".
 * `accountNumber` defaults to BANK.account, which every such account shares.
 */
export async function createUser(request: APIRequestContext, contact: string, username: string, accountNumber: string = BANK.account): Promise<string> {
  expect((await request.post("/api/v1/auth/code", { data: { contact } })).ok()).toBe(true);
  const code = await lastCode(request, contact);
  const verified = await request.post("/api/v1/auth/verify", { data: { contact, code } });
  expect(verified.ok()).toBe(true);
  const { ticket } = (await verified.json()) as { ticket: string };
  const res = await request.post("/api/v1/signup", {
    data: { ticket, username, bankCode: BANK.code, accountNumber },
  });
  expect(res.ok()).toBe(true);
  return code; // the code already used, so a later sign-in can wait for a fresh one
}

/** Pays the user as a payer would: an intent for the address, then the chain event and its confirmations. */
export async function pay(page: Page, username: string, payerName: string, amount: string, sent = amount): Promise<void> {
  await expect
    .poll(async () => ((await (await page.request.get("/api/v1/me")).json()) as { walletStatus: string }).walletStatus)
    .toBe("ready");
  const made = await page.request.post(`/api/v1/public/${username}/intents`, { data: { payerName, amount } });
  expect(made.ok()).toBe(true);
  const { addresses } = (await made.json()) as { addresses: { chain: string; address: string }[] };
  const to = addresses.find((a) => a.chain === "base")?.address;
  expect(to).toBeTruthy();
  const emitted = await page.request.post("/api/v1/_test/chain/emit", { data: { to, amount: sent } });
  expect(emitted.ok()).toBe(true);
  const { txHash } = (await emitted.json()) as { txHash: string };
  const confirmed = await page.request.post("/api/v1/_test/chain/confirm", { data: { txHash, n: 12 } });
  expect(confirmed.ok()).toBe(true);
  // The indexer's hook (the worker's own chain poll runs only every 15 s): a hint, then the worker credits it.
  const hook = await page.request.post("/api/v1/hooks/chain", {
    data: { chain: "base", txHash },
    headers: { "x-settle-hook": "e2e-chain-hook-secret-0123456789" },
  });
  expect(hook.ok()).toBe(true);
}

/**
 * A headless browser has no push service to subscribe with, and the suite sends nothing to one. So the page's
 * PushManager is replaced: a subscription is made up (a real push service's address shape) and kept in localStorage
 * with the key it was made with. How often the page asked is kept in a cookie, so clearing storage leaves it.
 * A headless browser also reports permission as refused, so the question is replaced too: unasked until the page
 * asks, then allowed. The context is granted the permission for real, so the service worker can show notifications.
 */
export async function fakePushService(context: BrowserContext): Promise<string> {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const base = `https://fcm.googleapis.com/fcm/send/e2e-${unique()}`;
  await context.grantPermissions(["notifications"], { origin: BASE_URL });
  await context.addInitScript(
    ({ base, p256dh, auth }) => {
      const KEY = "e2e-push-subscription";
      const wrap = (raw: string | null) => {
        if (!raw) return null;
        const { key, ...json } = JSON.parse(raw) as { endpoint: string; keys: Record<string, string>; key: number[] };
        const options = { applicationServerKey: new Uint8Array(key).buffer };
        return { endpoint: json.endpoint, options, toJSON: () => json, unsubscribe: async () => (localStorage.removeItem(KEY), true) };
      };
      if (!("PushManager" in window)) return;
      const asks = () => Number(/(?:^|; )e2e-asks=(\d+)/.exec(document.cookie)?.[1] ?? 0);
      Object.defineProperty(Notification, "permission", { configurable: true, get: () => (asks() ? "granted" : "default") });
      Notification.requestPermission = async () => ((document.cookie = `e2e-asks=${asks() + 1}; path=/`), "granted");
      PushManager.prototype.getSubscription = async () => wrap(localStorage.getItem(KEY)) as PushSubscription | null;
      PushManager.prototype.subscribe = async (options) => {
        const key = Array.from(new Uint8Array(options?.applicationServerKey as ArrayBuffer));
        localStorage.setItem(KEY, JSON.stringify({ endpoint: `${base}-${Math.random().toString(36).slice(2)}`, keys: { p256dh, auth }, key }));
        return wrap(localStorage.getItem(KEY)) as PushSubscription;
      };
    },
    { base, p256dh: ecdh.getPublicKey("base64url"), auth: randomBytes(16).toString("base64url") },
  );
  return base;
}

/** How many times the page has asked for permission. */
export const asks = (page: Page): Promise<number> => page.evaluate(() => Number(/(?:^|; )e2e-asks=(\d+)/.exec(document.cookie)?.[1] ?? 0));
export const endpointHere = (page: Page): Promise<string | null> =>
  page.evaluate(() => (JSON.parse(localStorage.getItem("e2e-push-subscription") ?? "null") as { endpoint: string } | null)?.endpoint ?? null);
