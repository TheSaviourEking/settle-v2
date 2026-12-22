import type { Locator } from "@playwright/test";
import postgres from "postgres";
import { BANK, expect, ipHeaders, lastCode, newContact, newUsername, test, BASE_URL, E2E_DB_URL, SITE_URL } from "./helpers";

const FOUR_HUNDRED = "400000000"; // $400.00 in micro-units
const HOOK_SECRET = "e2e-chain-hook-secret-0123456789";
const SERIAL = /^STL-[0-9A-Z]{4}-\d{4}$/;

/** Every path `d` of the Mark drawn inside the locator, in order: the Mark's whole shape as one string. */
const markPaths = async (scope: Locator): Promise<string> =>
  (await scope.locator("svg.stl-mark path").evaluateAll((els) => els.map((e) => e.getAttribute("d") ?? ""))).join("|");

test("slice: Ada signs up, Hans pays her $400 link, both hold the same receipt, a replay changes nothing", async ({ page, request, browser }) => {
  const contact = newContact();
  const username = newUsername();

  // 1. Ada signs up through the pages.
  await page.goto("/signup");
  await page.getByLabel("Email").fill(contact);
  await page.getByRole("button", { name: "Send me a code" }).click();
  await page.getByLabel("6-digit code").fill(await lastCode(request, contact));
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Bank").selectOption({ label: BANK.name });
  await page.getByLabel("Account number").fill(BANK.account);
  await page.getByRole("button", { name: "Check account" }).click();
  await page.getByRole("button", { name: "Yes, that's me" }).click();
  await page.getByLabel("Username").fill(username);
  await expect(page.getByText(`${new URL(SITE_URL).host}/${username} is free`)).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/home$/);
  await expect(page.getByTestId("balance").getByRole("img", { name: "$0.00" })).toBeVisible();
  await expect
    .poll(async () => ((await (await page.request.get("/api/v1/me")).json()) as { walletStatus: string }).walletStatus)
    .toBe("ready");

  // 2. She creates a $400 "Logo" link.
  await page.goto("/requests/new");
  await page.getByLabel("Amount").fill("400");
  await page.getByLabel("What's it for?").fill("Logo");
  await page.getByRole("button", { name: "Create link" }).click();
  const shown = (await page.getByTestId("created-link").innerText()).trim();
  const path = shown.slice(new URL(SITE_URL).host.length);
  expect(path).toMatch(new RegExp(`^/${username}/[a-z0-9]+`));
  await page.goto("/home");
  await expect(page.getByTestId("balance").getByRole("img", { name: "$0.00" })).toBeVisible();

  // 3. Hans, in his own context with his own address, opens the link and pays.
  const hans = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  const hansPage = await hans.newPage();
  await hansPage.goto(path);
  await expect(hansPage.getByLabel("Amount")).toHaveValue("400.00");
  await hansPage.getByLabel("Your name").fill("Hans Becker");
  await hansPage.getByRole("button", { name: /^Pay / }).click();
  await hansPage.getByRole("button", { name: "Paying from a crypto wallet?" }).click();
  const to = (await hansPage.getByTestId("pay-address").innerText()).trim();

  const emitted = await hans.request.post("/api/v1/_test/chain/emit", { data: { to, amount: FOUR_HUNDRED } });
  expect(emitted.ok()).toBe(true);
  const { txHash } = (await emitted.json()) as { txHash: string };
  expect((await hans.request.post("/api/v1/_test/chain/confirm", { data: { txHash, n: 12 } })).ok()).toBe(true);
  // The indexer only tells the API a hash. The worker reads the chain and credits.
  const hint = () =>
    hans.request.post("/api/v1/hooks/chain", { data: { chain: "base", txHash }, headers: { "x-settle-hook": HOOK_SECRET } });
  expect((await hint()).ok()).toBe(true);

  // 4. Ada's home shows the arrive moment and $400.00.
  const moment = page.getByRole("dialog", { name: "Money arrives" });
  await expect(moment).toBeVisible({ timeout: 25_000 });
  await expect(moment.getByText("Hans Becker paid you")).toBeVisible();
  await expect(moment.getByRole("img", { name: "$400.00" }).first()).toBeVisible();
  await moment.getByRole("button", { name: "Done" }).click();
  const balance = page.getByTestId("balance").getByRole("img", { name: "$400.00" });
  await expect(balance).toBeVisible();

  // 5. Hans's Received view and Ada's activity point at the same receipt, drawn with the same Mark.
  const received = hansPage.getByTestId("received");
  await expect(received).toBeVisible({ timeout: 25_000 });
  const hansHref = await received.getByRole("link", { name: "View receipt" }).getAttribute("href");
  expect(hansHref).toMatch(/^\/r\/STL-[0-9A-Z]{4}-\d{4}$/);
  const adaRow = page.getByTestId("activity").getByRole("listitem").filter({ hasText: "Hans Becker" });
  await expect(adaRow).toHaveCount(1);
  const adaHref = await adaRow.getByRole("link", { name: SERIAL }).getAttribute("href");
  expect(adaHref).toBe(`${SITE_URL}${hansHref}`); // the receipt is a page of the public site

  // The Mark's detail follows its size, so the same payment is compared at the same size: on the receipt.
  await adaRow.getByRole("link", { name: SERIAL }).click();
  await expect(page).toHaveURL(new RegExp(`${hansHref}$`));
  await expect(page.getByTestId("receipt-serial")).toHaveText(SERIAL);
  const adaMark = await markPaths(page.getByRole("img", { name: /^Payment mark for STL-/ }));
  expect(adaMark).not.toBe("");
  await hansPage.getByRole("link", { name: "View receipt" }).click();
  await expect(hansPage).toHaveURL(new RegExp(`${hansHref}$`));
  // Both receipt pages must show the same serial, not just the same URL.
  const adaSerial = (await page.getByTestId("receipt-serial").innerText()).trim();
  await expect(hansPage.getByTestId("receipt-serial")).toHaveText(adaSerial);
  expect(await markPaths(hansPage.getByRole("img", { name: /^Payment mark for STL-/ }))).toBe(adaMark);

  // 6. The same transfer reported again. The API dedupes the hook by key, so a second POST enqueues
  // nothing. The SQL re-queue is used because it replays the exact stored payload through the worker's
  // handler, as a lease-expiry redelivery would; the worker runs it again and must credit nothing.
  expect((await hint()).ok()).toBe(true);
  const sql = postgres(E2E_DB_URL, { max: 1, onnotice: () => {} });
  try {
    const key = `hook:base:${txHash.toLowerCase()}`;
    const before = await sql`select status from outbox where topic = 'deposit.hint' and key = ${key}`;
    expect(before).toHaveLength(1);
    await sql`update outbox set status = 'pending', attempts = 0, leased_by = null, leased_until = null,
              available_at = now() + interval '1 second' where topic = 'deposit.hint' and key = ${key}`;
    await expect
      .poll(async () => (await sql`select status from outbox where topic = 'deposit.hint' and key = ${key}`)[0]?.["status"], { timeout: 20_000 })
      .toBe("done");
  } finally {
    await sql.end();
  }
  await page.goto("/home");
  await expect(page.getByTestId("balance").getByRole("img", { name: "$400.00" })).toBeVisible();
  await expect(page.getByTestId("activity").getByRole("listitem")).toHaveCount(1);
  expect(((await (await page.request.get("/api/v1/me")).json()) as { walletStatus: string }).walletStatus).toBe("ready");
  await hans.close();
});
