import { expect, test as base, type APIRequestContext } from "@playwright/test";
import { assertSmokeHost, localTlsOnly } from "./smokeGuard";

// `pnpm e2e:smoke` after every staging deploy (and against the local Caddy stack):
//   E2E_BASE_URL=https://app.staging.example E2E_SITE_URL=https://staging.example TEST_ROUTES_KEY=... pnpm e2e:smoke
// E2E_BASE_URL is the customer app; E2E_SITE_URL the public site, where payment links and receipts are.
// Staging runs on fakes, so the "deposit" is the fake chain's. The api's test routes answer only with
// the x-settle-test-key header. Smoke accounts use the reserved recipient domain @smoke.settle.test: the api
// delivers those to the fake notifier (readable through last-code) and never to a real provider, so staging
// keeps its real email and SMS providers.
const BASE = process.env["E2E_BASE_URL"];
const SITE = process.env["E2E_SITE_URL"] ?? BASE;
const TEST_KEY = process.env["TEST_ROUTES_KEY"] ?? "";
const AMOUNT = "25000000"; // $25.00 in micro-units

// `request` carries the test key and talks only to the staging origin. The browser page does not get it.
// No x-forwarded-for here, on purpose: the address Caddy sees is the runner's own.
const test = base.extend<{ request: APIRequestContext }>({
  request: async ({ playwright }, use) => {
    const ctx = await playwright.request.newContext({ baseURL: BASE ?? "", ignoreHTTPSErrors: localTlsOnly(BASE), extraHTTPHeaders: { "x-settle-test-key": TEST_KEY } });
    await use(ctx);
    await ctx.dispose();
  },
});

test.skip(!BASE, "E2E_BASE_URL is not set");
test.beforeAll(() => {
  assertSmokeHost(BASE);
  assertSmokeHost(SITE);
  if (TEST_KEY.length < 32) throw new Error("smoke test: set TEST_ROUTES_KEY to the environment's test-routes key");
});

async function readCode(request: APIRequestContext, contact: string): Promise<string> {
  let code = "";
  await expect(async () => {
    const res = await request.get(`/api/v1/_test/last-code?contact=${encodeURIComponent(contact)}`);
    expect(res.ok(), "last-code (is the test key right, and the notifier fake?)").toBe(true);
    code = ((await res.json()) as { code: string }).code;
  }).toPass({ timeout: 15_000 });
  return code;
}

test("sign up, create a link, pay it from the fake chain, see the receipt", async ({ page, request }) => {
  const stamp = Date.now();
  const contact = `smoke-${stamp}@smoke.settle.test`;
  const username = `smoke_${stamp.toString(36)}`; // 3-20 chars, lowercase, no hyphen

  // 1. Sign up.
  expect((await request.post("/api/v1/auth/code", { data: { contact } })).ok()).toBe(true);
  const code = await readCode(request, contact);
  const verified = await request.post("/api/v1/auth/verify", { data: { contact, code } });
  expect(verified.ok()).toBe(true);
  const { ticket } = (await verified.json()) as { ticket: string };
  const signup = await request.post("/api/v1/signup", { data: { ticket, username, bankCode: "058", accountNumber: "0123456789" } });
  expect(signup.ok()).toBe(true);
  await expect
    .poll(async () => ((await (await request.get("/api/v1/me")).json()) as { walletStatus: string }).walletStatus, { timeout: 30_000 })
    .toBe("ready");

  // 1b. Cash-out is wired: the options (bank accounts, limits, fee) answer for the signed-in smoke user,
  // and never carry the full account number.
  const options = await request.get("/api/v1/cashout/options");
  expect(options.status(), "GET /v1/cashout/options").toBe(200);
  const optionsText = JSON.stringify(await options.json());
  expect(optionsText).toContain("bankAccounts");
  expect(optionsText).not.toContain("0123456789");

  // 1c. The public profile shows the trust fields (read-only, no auth): a verified bank, the member-since month
  // and the payments count. The bank itself is never named.
  const profile = await request.get(`/api/v1/public/${username}`);
  expect(profile.status(), "GET /v1/public/:username").toBe(200);
  const profileBody = (await profile.json()) as { verifiedBank: boolean; memberSince: string | null; paymentsReceived: number | null };
  expect(profileBody.verifiedBank).toBe(true);
  expect(profileBody.memberSince).toMatch(/^\d{4}-\d{2}$/);
  expect(profileBody.paymentsReceived).toBe(0);
  expect(JSON.stringify(profileBody)).not.toMatch(/bank(Code|Name)|0123456789/);

  // 2. Create a link.
  const created = await request.post("/api/v1/links", { data: { amount: AMOUNT, note: "Smoke test" }, headers: { origin: BASE ?? "" } });
  expect(created.ok()).toBe(true);
  const link = (await created.json()) as { slug: string };

  // 3. Pay it: the payer's page shows an address, the fake chain sends to it, the indexer sees it.
  await page.goto(`${SITE}/${username}/${link.slug}`);
  await page.getByLabel("Your name").fill("Smoke Payer");
  await page.getByRole("button", { name: /^Pay / }).click();
  await page.getByRole("button", { name: "Paying from a crypto wallet?" }).click();
  const to = (await page.getByTestId("pay-address").innerText()).trim();
  const emitted = await request.post("/api/v1/_test/chain/emit", { data: { to, amount: AMOUNT } });
  expect(emitted.ok()).toBe(true);
  const { txHash } = (await emitted.json()) as { txHash: string };
  expect((await request.post("/api/v1/_test/chain/confirm", { data: { txHash, n: 12 } })).ok()).toBe(true);

  // 4. See the receipt (the worker's poller finds the deposit; no hook secret is needed or used).
  await expect(page.getByTestId("received")).toBeVisible({ timeout: 90_000 });
  await page.getByRole("link", { name: "View receipt" }).click();
  await expect(page).toHaveURL(/\/r\/STL-[0-9A-Z]{4}-\d{4}$/);
  await expect(page.getByTestId("receipt-serial")).toHaveText(/^STL-[0-9A-Z]{4}-\d{4}$/);
});

test("the rate-limit bucket is the caller's own address, not a forged x-forwarded-for", async ({ request }) => {
  const forged = "6.6.6.6";
  const res = await request.get("/api/v1/_debug/ip", { headers: { "x-forwarded-for": forged } });
  expect(res.ok()).toBe(true);
  const { bucket } = (await res.json()) as { bucket: string };
  expect(bucket).toBeTruthy();
  expect(bucket).not.toBe(forged);
  // The runner's address, when the workflow knows it (a runner behind NAT has no way to read its own).
  const expected = process.env["E2E_RUNNER_IP"];
  if (expected) expect(bucket).toBe(expected);
});

test("the test routes answer 404, not 401, without the key", async ({ playwright }) => {
  // The key gate is a staging rule (SETTLE_ENV=staging); the local rehearsal stack runs as `local`.
  test.skip(new URL(BASE ?? "https://x.invalid").hostname.endsWith("localhost"), "the key gate applies on staging only");
  const bare = await playwright.request.newContext({ baseURL: BASE ?? "", ignoreHTTPSErrors: localTlsOnly(BASE) });
  for (const path of ["/api/v1/_test/last-code?contact=x@example.com", "/api/v1/_debug/ip"]) {
    expect((await bare.get(path)).status(), path).toBe(404);
  }
  await bare.dispose();
});
