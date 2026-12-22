import type { APIRequestContext, Page, PlaywrightWorkerArgs } from "@playwright/test";
import { BASE_URL, createUser, expect, ipHeaders, lastCode, newContact, newUsername, pay, test } from "./helpers";

const HUNDRED = "100000000";

// The flag overlay and screening blocks are shared, process-wide state. This file's tests run one after the other
// on one worker, switch withdrawals on for the group and switch them off again afterwards. Each test uses its own
// random address, so a screening block never reaches another test.
test.describe.configure({ mode: "default" });

async function setWithdrawals(playwright: PlaywrightWorkerArgs["playwright"], on: boolean): Promise<void> {
  const api = await playwright.request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  try {
    expect((await api.post("/api/v1/_test/config/flags", { data: { withdrawalsEnabled: on } })).ok()).toBe(true);
  } finally {
    await api.dispose();
  }
}

test.beforeAll(async ({ playwright }) => setWithdrawals(playwright, true));
test.afterAll(async ({ playwright }) => setWithdrawals(playwright, false));

const newAddress = (): string => `0x${Array.from({ length: 40 }, () => Math.floor(Math.random() * 16).toString(16)).join("")}`;
const mask = (a: string): string => `${a.slice(0, 4)}…${a.slice(-4)}`;

interface Account {
  contact: string;
  username: string;
  /** The newest code already used, so the next wait is for a fresh one. */
  used: string;
}

/** Signed in on `page`, holding $100.00, on Tier 2 (or Tier 1 when `tier` is 1). */
async function funded(page: Page, tier: 1 | 2 = 2): Promise<Account> {
  const contact = newContact();
  const username = newUsername();
  const used = await createUser(page.request, contact, username);
  await pay(page, username, "Hans Becker", HUNDRED);
  if (tier === 2) expect((await page.request.post("/api/v1/_test/users/tier", { data: { username, tier: 2 } })).ok()).toBe(true);
  await page.goto("/home");
  await expect(page.getByTestId("balance").getByRole("img", { name: "$100.00" })).toBeVisible({ timeout: 20_000 });
  return { contact, username, used };
}

const nextCode = async (page: Page, a: Account): Promise<string> => {
  const code = await lastCode(page.request, a.contact, a.used);
  a.used = code;
  return code;
};

const balance = async (request: APIRequestContext): Promise<string> => ((await (await request.get("/api/v1/me")).json()) as { balance: string }).balance;

/** Settings, the disclosure, then Wallet addresses. */
async function openCrypto(page: Page): Promise<void> {
  await page.goto("/settings");
  const disclosure = page.getByRole("button", { name: "Sending to a crypto wallet?" });
  await expect(disclosure).toBeVisible();
  await disclosure.click();
  await page.getByRole("link", { name: /^Wallet addresses/ }).click();
  await expect(page.getByRole("heading", { name: "Wallet addresses" })).toBeVisible();
}

/** Adds an address with its code. Leaves the page on "Added". */
async function addAddress(page: Page, a: Account, address: string, label: string): Promise<void> {
  await page.getByRole("button", { name: "Add an address" }).click();
  await page.getByLabel("Address on Base").fill(address);
  await page.getByLabel("Name it (optional)").fill(label);
  await page.getByRole("button", { name: "Check address" }).click();
  await expect(page.getByRole("heading", { name: "Confirm it's you" })).toBeVisible();
  await page.getByLabel("6-digit code").fill(await nextCode(page, a));
  await page.getByRole("button", { name: "Add address" }).click();
  await expect(page.getByText(/^Added\. It can receive money from /)).toBeVisible();
}

async function ripen(page: Page, a: Account, address: string): Promise<void> {
  expect((await page.request.post("/api/v1/_test/withdraw-addresses/ripen", { data: { username: a.username, address } })).ok()).toBe(true);
}

test("a Tier 2 user adds an address with a code; it is cooling off; after ripening, $20 withdraws and the balance drops by $20.06", async ({ page }) => {
  test.setTimeout(150_000);
  const a = await funded(page);
  const address = newAddress();

  await openCrypto(page);
  await expect(page.getByText("Send dollars as USDC on Base to a wallet you own. Settle checks every address, and a new address can receive money 24 hours after you add it.")).toBeVisible();
  await expect(page.getByText("No addresses yet")).toBeVisible();
  await addAddress(page, a, address, "Savings");
  expect(await page.content()).not.toContain(address);
  await page.getByRole("button", { name: "Back to addresses" }).click();

  const row = page.getByTestId("saved-address").filter({ hasText: "Savings" });
  await expect(row).toContainText(mask(address));
  await expect(row).toContainText(/Ready from /);
  // Cooling off: nothing to send to yet.
  await expect(row.getByRole("button", { name: "Send to it" })).toHaveCount(0);

  await ripen(page, a, address);
  await page.reload();
  const ripe = page.getByTestId("saved-address").filter({ hasText: "Savings" });
  await expect(ripe).toContainText("Ready");
  await expect(ripe).not.toContainText("Ready from");

  await ripe.getByRole("button", { name: "Send to it" }).click();
  await page.getByLabel("Amount").fill("20");
  await page.getByRole("button", { name: "Review" }).click();
  await expect(page.getByRole("heading", { name: "Confirm" })).toBeVisible();
  await expect(page.getByText(`You send $20.00 USDC on Base to Savings ${mask(address)}`)).toBeVisible();
  await expect(page.getByTestId("network-cost")).toHaveText("$0.10");
  await expect(page.getByTestId("you-pay")).toHaveText("$20.10");
  await page.getByRole("button", { name: "Send $20.00" }).click();

  await expect(page.getByRole("heading", { name: "Confirm it's you" })).toBeVisible();
  await page.getByLabel("6-digit code").fill(await nextCode(page, a));
  await page.getByRole("button", { name: "Send $20.00" }).click();

  await expect(page).toHaveURL(/\/activity\/STL-/);
  await expect(page.getByTestId("withdrawal-status")).toBeVisible();
  await expect(page.getByText(/has it now\.$/)).toBeVisible({ timeout: 90_000 });
  // Outside the crypto screens there are no crypto words.
  expect(await page.locator("body").innerText()).not.toMatch(/USDC|wallet|0x/i);

  await page.goto("/home");
  await expect(page.getByTestId("balance").getByRole("img", { name: "$79.94" })).toBeVisible({ timeout: 20_000 });
  const line = page.getByRole("listitem").filter({ hasText: `···${address.slice(-4)}` });
  await expect(line).toContainText("Sent to a saved address");
  await expect(line).toContainText("−");
  expect(await page.locator("body").innerText()).not.toMatch(/wallet/i);

  // The serial opens the same status.
  await line.getByRole("link", { name: /^STL-/ }).click();
  await expect(page.getByTestId("withdrawal-status")).toBeVisible();
  expect(BigInt(await balance(page.request))).toBe(79_940_000n);
});

test("a blocked address is refused and nothing is saved", async ({ page }) => {
  const a = await funded(page);
  const address = newAddress();
  expect((await page.request.post("/api/v1/_test/screening/block", { data: { address } })).ok()).toBe(true);

  await openCrypto(page);
  await page.getByRole("button", { name: "Add an address" }).click();
  await page.getByLabel("Address on Base").fill(address);
  await page.getByRole("button", { name: "Check address" }).click();
  await expect(page.getByText("We can't send to this address.")).toBeVisible();
  await expect(page.getByText("Nothing was saved.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Confirm it's you" })).toHaveCount(0);

  const saved = (await (await page.request.get("/api/v1/withdraw-addresses")).json()) as { addresses: unknown[] };
  expect(saved.addresses).toEqual([]);
  expect(a.username).toBeTruthy();
});

test("an address that is blocked by confirm time is refused again, and the dollars stay in the balance", async ({ page }) => {
  test.setTimeout(120_000);
  const a = await funded(page);
  const address = newAddress();
  await openCrypto(page);
  await addAddress(page, a, address, "Savings");
  await ripen(page, a, address);
  await page.reload();
  await page.getByTestId("saved-address").getByRole("button", { name: "Send to it" }).click();
  await page.getByLabel("Amount").fill("20");
  await page.getByRole("button", { name: "Review" }).click();
  await expect(page.getByTestId("you-pay")).toHaveText("$20.10");

  // Screened again at confirm: the address was fine when it was added.
  expect((await page.request.post("/api/v1/_test/screening/block", { data: { address } })).ok()).toBe(true);
  await page.getByRole("button", { name: "Send $20.00" }).click();
  await page.getByLabel("6-digit code").fill(await nextCode(page, a));
  await page.getByRole("button", { name: "Send $20.00" }).click();

  await expect(page.getByRole("heading", { name: "Confirm", exact: true })).toBeVisible();
  await expect(page.getByText("We can't send to this address.")).toBeVisible();
  await expect(page.getByText("Nothing was sent, and your dollars are still in your balance.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Send $20.00" })).toBeDisabled();
  expect(BigInt(await balance(page.request))).toBe(100_000_000n);
});

test("a Tier 1 user is told what opens sending to a crypto wallet, and can't open the wallet screens", async ({ page }) => {
  await funded(page, 1);
  expect(((await (await page.request.get("/api/v1/me")).json()) as { canWithdraw: boolean }).canWithdraw).toBe(false);
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  // Withdrawals are on (this file's beforeAll): the list answers TIER_REQUIRED, and Settings says what opens it.
  const disclosure = page.getByRole("button", { name: "Sending to a crypto wallet?" });
  await expect(disclosure).toBeVisible();
  await disclosure.click();
  const tier = page.getByTestId("crypto-tier");
  await expect(tier).toContainText("Sending to a crypto wallet needs Tier 2. Your balance is unchanged. Getting paid is never paused by a limit.");
  await expect(tier).toContainText("Verify your NIN and BVN to reach Tier 2, $2,000 a day.");
  await expect(tier.getByRole("link", { name: "Verify" })).toHaveAttribute("href", "/settings/verify?return=/settings/crypto");
  // No wallet list, address or USDC word below Tier 2.
  await expect(page.getByRole("link", { name: /^Wallet addresses/ })).toHaveCount(0);
  expect(await page.locator("body").innerText()).not.toMatch(/USDC|0x/i);
  await page.goto("/settings/crypto");
  await expect(page).toHaveURL(/\/settings$/);
});

for (const theme of ["light", "dark"] as const) {
  test(`the crypto screens fit 400px (${theme})`, async ({ browser }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({ viewport: { width: 400, height: 800 }, reducedMotion: "reduce", baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
    await context.addCookies([{ name: "settle_theme", value: theme, url: BASE_URL }]);
    const page = await context.newPage();
    const a = await funded(page);
    const check = async (name: string) => {
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${name} scrolls sideways`).toBeLessThanOrEqual(0);
    };
    await openCrypto(page);
    await check("crypto-empty");
    await page.getByRole("button", { name: "Add an address" }).click();
    await check("crypto-add");
    const address = newAddress();
    await page.getByLabel("Address on Base").fill(address);
    await page.getByLabel("Name it (optional)").fill("Savings account with a long name");
    await page.getByRole("button", { name: "Check address" }).click();
    await expect(page.getByRole("heading", { name: "Confirm it's you" })).toBeVisible();
    await check("crypto-code");
    await page.getByLabel("6-digit code").fill(await nextCode(page, a));
    await page.getByRole("button", { name: "Add address" }).click();
    await expect(page.getByText(/^Added\. It can receive money from /)).toBeVisible();
    await check("crypto-added");
    await ripen(page, a, address);
    await page.getByRole("button", { name: "Back to addresses" }).click();
    await page.reload();
    await check("crypto-list");
    await page.getByRole("button", { name: "Send to it" }).click();
    await check("crypto-amount");
    await page.getByLabel("Amount").fill("20");
    await page.getByRole("button", { name: "Review" }).click();
    await expect(page.getByTestId("you-pay")).toBeVisible();
    await check("crypto-confirm");
    await context.close();
  });
}

test("an unknown receipt number says so without cash-out words", async ({ page }) => {
  await funded(page, 1);
  await page.goto("/activity/STL-ZZZZ-0000");
  // Next.js keeps an empty route announcer with the alert role: look for ours by its words.
  await expect(page.getByRole("alert").filter({ hasText: /\S/ })).toHaveText("We couldn't find that.");
  expect(await page.getByRole("main").innerText()).not.toMatch(/cash out/i); // the laptop menu has its own "Cash out"
});
