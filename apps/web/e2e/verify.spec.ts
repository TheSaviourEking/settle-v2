import postgres from "postgres";
import type { APIRequestContext, Page } from "@playwright/test";
import { BANK, BASE_URL, createUser, expect, ipHeaders, lastCode, newContact, newUsername, pay, test, SITE_URL, E2E_DB_URL } from "./helpers";

const HUNDRED = "100000000";
const SAFE = "Your balance and limits are unchanged.";

/** The fake bank's account holder, ADA OKONKWO, as an ID would name her. */
const ADA = { first: "Ada", middle: null, last: "Okonkwo" };

/** A fresh 11-digit number for this test: IDs are claimed by one account, and one ending 99 makes the fake answer "unknown". */
function idNumber(): string {
  for (;;) {
    const n = `${Math.floor(1 + Math.random() * 9)}${Array.from({ length: 10 }, () => Math.floor(Math.random() * 10)).join("")}`;
    if (!n.endsWith("99")) return n;
  }
}

type Name = { first: string; middle: string | null; last: string };

/** What the fake identity provider answers for this number from now on. Without `dob`, its default date of birth. */
async function setIdentity(request: APIRequestContext, kind: "nin" | "bvn", number: string, name: Name, dob?: string): Promise<void> {
  const res = await request.post("/api/v1/_test/kyc/identity", { data: { kind, number, name, ...(dob ? { dob } : {}) } });
  expect(res.ok()).toBe(true);
}

/** A NIN and a BVN for one person, by default Ada with the bank's name and the default date of birth. */
async function ids(request: APIRequestContext, nin: { name?: Name } = {}, bvn: { name?: Name; dob?: string } = {}): Promise<{ nin: string; bvn: string }> {
  const n = { nin: idNumber(), bvn: idNumber() };
  await setIdentity(request, "nin", n.nin, nin.name ?? ADA);
  await setIdentity(request, "bvn", n.bvn, bvn.name ?? nin.name ?? ADA, bvn.dob);
  return n;
}

/** Signed in on `page` as a new Tier 1 user. */
async function signedIn(page: Page): Promise<{ contact: string; username: string; used: string }> {
  const contact = newContact();
  const username = newUsername();
  const used = await createUser(page.request, contact, username);
  return { contact, username, used };
}

async function walletReady(request: APIRequestContext): Promise<void> {
  await expect.poll(async () => ((await (await request.get("/api/v1/me")).json()) as { walletStatus: string }).walletStatus).toBe("ready");
}

/** Fills the Tier 2 form and presses Verify. */
async function submitIds(page: Page, n: { nin: string; bvn: string }): Promise<void> {
  await page.getByLabel("NIN").fill(n.nin);
  await page.getByLabel("BVN").fill(n.bvn);
  await page.getByRole("button", { name: "Verify" }).click();
}

/** The page's own alerts and statuses: Next's route announcer is an empty role=alert too. */
const alertOf = (page: Page) => page.getByRole("alert").filter({ hasText: /\S/ });

/** No verify prompt, missing-ID ask or link to Settings › Verify anywhere on the page. */
async function noVerifyAsk(page: Page): Promise<void> {
  await expect(page.getByTestId("verify-prompt")).toHaveCount(0);
  await expect(page.getByText(/Verify your|raise it to|Add an ID document|Add your (NIN|BVN)/)).toHaveCount(0);
  await expect(page.locator('a[href^="/settings/verify"]')).toHaveCount(0);
}

test("a new user signs up, receives, cashes out and sends without ever being asked for ID", async ({ page, request, browser }) => {
  test.setTimeout(180_000);
  const visited: string[] = [];
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) visited.push(f.url());
  });

  // Someone to send to.
  const other = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  const tunde = newUsername();
  await createUser((await other.newPage()).request, newContact(), tunde);

  // Sign-up, through the screens.
  const contact = newContact();
  const username = newUsername();
  await page.goto("/signup");
  await noVerifyAsk(page);
  await page.getByLabel("Email").fill(contact);
  await page.getByRole("button", { name: "Send me a code" }).click();
  const signinCode = await lastCode(request, contact);
  await page.getByLabel("6-digit code").fill(signinCode);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/signup\/bank$/);
  await noVerifyAsk(page);
  await page.getByLabel("Bank").selectOption({ label: BANK.name });
  await page.getByLabel("Account number").fill(BANK.account);
  await page.getByRole("button", { name: "Check account" }).click();
  await page.getByRole("button", { name: "Yes, that's me" }).click();
  await expect(page).toHaveURL(/\/signup\/username$/);
  await noVerifyAsk(page);
  await page.getByLabel("Username").fill(username);
  await expect(page.getByText(`${new URL(SITE_URL).host}/${username} is free`)).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/home$/);
  await noVerifyAsk(page);

  // Receive: the pay page, then the money on Home.
  await page.goto(`/${username}`);
  await expect(page.getByRole("heading", { name: "Ada Okonkwo" })).toBeVisible();
  await noVerifyAsk(page);
  await pay(page, username, "Hans Becker", HUNDRED);
  await page.goto("/home");
  await expect(page.getByTestId("balance").getByRole("img", { name: "$100.00" })).toBeVisible({ timeout: 20_000 });
  await noVerifyAsk(page);

  // Cash out $20. (Straight to the page: the arrive moment may still be over Home's buttons.)
  await page.goto("/cash-out");
  await expect(page.getByTestId("limit-line")).toBeVisible();
  await noVerifyAsk(page);
  await page.getByLabel("Amount").fill("20");
  await page.getByRole("button", { name: "Review" }).click();
  await expect(page.getByText("This rate is held for you")).toBeVisible();
  await noVerifyAsk(page);
  await page.getByRole("button", { name: "Confirm cash out" }).click();
  await expect(page.getByRole("heading", { name: "Confirm it's you" })).toBeVisible();
  const cashoutCode = await lastCode(request, contact, signinCode);
  await page.getByLabel("6-digit code").fill(cashoutCode);
  await page.getByRole("button", { name: "Confirm cash out" }).click();
  await expect(page).toHaveURL(/\/activity\/STL-/);
  await noVerifyAsk(page);

  // Send Tunde $5.
  await page.goto("/send");
  await page.getByLabel("Username").fill(tunde);
  await page.getByRole("button", { name: /^Send to / }).click();
  await page.getByLabel("Amount").fill("5");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Confirm" })).toBeVisible();
  await noVerifyAsk(page);
  await page.getByRole("button", { name: "Send $5.00" }).click();
  await expect(page.getByRole("heading", { name: "Confirm it's you" })).toBeVisible();
  await page.getByLabel("6-digit code").fill(await lastCode(request, contact, cashoutCode));
  await page.getByRole("button", { name: "Send $5.00" }).click();
  await expect(page.getByTestId("send-status")).toBeVisible();
  await noVerifyAsk(page);

  expect(visited.filter((u) => new URL(u).pathname.startsWith("/settings/verify"))).toEqual([]);
  await other.close();
});

test("a tier 1 cash-out over the limit offers verify, and verifying returns to cash out", async ({ page }) => {
  test.setTimeout(60_000);
  await signedIn(page);
  await walletReady(page.request);
  const n = await ids(page.request);

  await page.goto("/cash-out");
  await expect(page.getByTestId("limit-line")).toHaveText("Left to cash out or send today: $0.00 used of $200.00");
  await page.getByLabel("Amount").fill("250");
  await page.getByRole("button", { name: "Review" }).click();
  // The API's words stand, with the verify line beside them.
  await expect(alertOf(page)).toHaveText("The most you can cash out at once today is $200.00. Your balance is unchanged. Getting paid is never paused by a limit.");
  const prompt = page.getByTestId("verify-prompt");
  await expect(prompt).toHaveText("Verify your NIN and BVN to raise it to $2,000 a day. Verify");
  await prompt.getByRole("link", { name: "Verify" }).click();
  await expect(page).toHaveURL(/\/settings\/verify\?return=\/cash-out$/);

  await expect(page.getByRole("heading", { name: "Raise your limit to $2,000 a day" })).toBeVisible();
  await submitIds(page, n);
  await expect(page.getByRole("heading", { name: "Verified" })).toBeVisible();
  await page.getByRole("button", { name: "Back to your cash out" }).click();
  await expect(page).toHaveURL(/\/cash-out$/);
  await expect(page.getByTestId("limit-line")).toHaveText("Left to cash out or send today: $0.00 used of $2,000.00");
});

test("a tier 1 user verifies a NIN and BVN and sees $2,000 a day", async ({ page }) => {
  const { username } = await signedIn(page);
  const n = await ids(page.request);
  // Payers see no identity row at Tier 1.
  await page.goto(`/${username}`);
  await expect(page.getByTestId("trust")).toBeVisible();
  await expect(page.getByText("Identity verified")).toHaveCount(0);

  await page.goto("/settings");
  const row = page.locator(".set-list").getByRole("link", { name: /^Verify/ });
  await expect(row).toContainText("Raise your limit");
  await row.click();
  await expect(page).toHaveURL(/\/settings\/verify$/);
  await expect(page.getByRole("heading", { name: "Raise your limit to $2,000 a day" })).toBeVisible();
  await submitIds(page, n);

  await expect(page.getByRole("heading", { name: "Verified" })).toBeVisible();
  await expect(page.getByTestId("verified-daily").getByRole("img", { name: "$2,000.00" })).toBeVisible();
  await expect(page.getByText("Your NIN and BVN matched your bank name, Ada Okonkwo. Cash out and send up to $2,000 a day.")).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page).toHaveURL(/\/settings\/limits$/);
  await expect(page.getByTestId("tier-2")).toContainText("You're here");
  expect(((await (await page.request.get("/api/v1/me")).json()) as { tier: number }).tier).toBe(2);
  await page.goto("/settings");
  await expect(page.locator(".set-list").getByRole("link", { name: /^Verify/ })).toContainText("Verified, Tier 2");
  // Payers now see it on the pay page.
  await page.goto(`/${username}`);
  await expect(page.getByTestId("trust").getByText("Identity verified")).toBeVisible();
});

test("a BVN that belongs to someone else shows the BVN mismatch state", async ({ page }) => {
  await signedIn(page);
  // Another person: neither name matches, and nor does the date of birth (with the default one it would be a partial match).
  const n = await ids(page.request, {}, { name: { first: "Chidi", middle: null, last: "Eze" }, dob: "1975-06-14" });

  await page.goto("/settings/verify");
  await submitIds(page, n);
  const note = alertOf(page);
  await expect(note).toHaveText(
    `That BVN doesn't belong to the person on that NIN, so we couldn't verify it. If your BVN and NIN records differ, email support@settleme.cash. ${SAFE}`,
  );
  await expect(note.getByRole("link", { name: "support@settleme.cash" })).toHaveAttribute("href", "mailto:support@settleme.cash");
  await expect(page.getByLabel("BVN")).toHaveAttribute("aria-invalid", "true");
  // Never disabled by a refusal, and no photo route is offered.
  await expect(page.getByRole("button", { name: "Verify" })).toBeEnabled();
  await expect(page.getByText(/photo/i)).toHaveCount(0);
  expect(((await (await page.request.get("/api/v1/me")).json()) as { tier: number }).tier).toBe(1);
});

test("a BVN that only partly matches shows the review state", async ({ page }) => {
  await signedIn(page);
  // The same names, another date of birth: a person checks it.
  const n = await ids(page.request, {}, { dob: "1975-06-14" });
  await page.goto("/settings/verify");
  await submitIds(page, n);
  await expect(page.getByTestId("verify-state")).toHaveText("We need a little longer to check.");
  await expect(page.getByText("The result will show in Settle within a day. Your balance and limits are unchanged, and getting paid works as normal.")).toBeVisible();
});

test("a flagged surname shows the review state", async ({ page }) => {
  await signedIn(page);
  // The bank's words in the other order still match the bank name, and the screen sees the surname "Ada". Flagging
  // that surname, rather than the default one, keeps the flag off every other test's identity.
  const swapped = { first: "Okonkwo", middle: null, last: "Ada" };
  const n = await ids(page.request, { name: swapped });
  const flag = (result: "review" | "clear") => page.request.post("/api/v1/_test/screening/person", { data: { lastName: swapped.last, result } });
  expect((await flag("review")).ok()).toBe(true);
  try {
    await page.goto("/settings/verify");
    await submitIds(page, n);
    await expect(page.getByTestId("verify-state")).toHaveText("We need a little longer to check.");
  } finally {
    expect((await flag("clear")).ok()).toBe(true);
  }
});

test("a verify retry while in review shows the review state", async ({ page }) => {
  await signedIn(page);
  const n = await ids(page.request, {}, { dob: "1975-06-14" });
  await page.goto("/settings/verify");
  await submitIds(page, n);
  await expect(page.getByTestId("verify-state")).toHaveText("We need a little longer to check.");

  // Coming back, still Tier 1: the open review comes first, never the empty form (I-1).
  await page.reload();
  await expect(page.getByTestId("verify-state")).toHaveText("We need a little longer to check.");
  await expect(page.getByText("The result will show in Settle within a day. Your balance and limits are unchanged, and getting paid works as normal.")).toBeVisible();
  await expect(page.getByLabel("NIN")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Verify" })).toHaveCount(0);
  // A retry the API still gets (another tab, an old form) is refused in its words.
  const retry = await page.request.post("/api/v1/verify/id", { data: n, headers: { origin: BASE_URL } });
  expect(((await retry.json()) as { error: { message: string } }).error.message).toBe(`We're already checking your details, and the result will show in Settle. ${SAFE}`);
  // Limits says the same: Tier 2 is being checked, not offered.
  await page.goto("/settings/limits");
  await expect(page.getByTestId("tier-2")).toContainText("Checking. The result will show here.");
  await expect(page.getByTestId("tier-2").getByRole("link")).toHaveCount(0);
});

test("a tier 2 user with no ID on file keeps tier 2 and is asked for the missing IDs on the check-up", async ({ page }) => {
  const { username } = await signedIn(page);
  expect((await page.request.post("/api/v1/_test/users/tier", { data: { username, tier: 2 } })).ok()).toBe(true);

  await page.goto("/settings/recovery");
  await expect(page.getByText("Add your NIN and BVN.")).toBeVisible();
  await page.goto("/settings/verify");
  await expect(page.getByTestId("verify-state")).toHaveText("Add your NIN and BVN.");
  await expect(page.getByText("Your limits stay the same. Nigerian rules ask for both your NIN and your BVN.")).toBeVisible();
  await expect(page.getByLabel("NIN")).toBeVisible();
  await expect(page.getByLabel("BVN")).toBeVisible();

  // The Settings index and a money flow never name a missing ID (D20).
  await page.goto("/settings");
  await expect(page.locator(".set-list").getByRole("link", { name: /^Verify/ })).toContainText("Verified, Tier 2");
  // The list: on a laptop Limits is open beside it, and says what each tier needs of anyone.
  await expect(page.locator(".set-list").getByText(/Add your|NIN|BVN/)).toHaveCount(0);
  await page.goto("/cash-out");
  await expect(page.getByTestId("limit-line")).toHaveText("Left to cash out or send today: $0.00 used of $2,000.00");
  await expect(page.getByText(/Add your|NIN|BVN/)).toHaveCount(0);
  await expect(page.getByTestId("verify-prompt")).toHaveCount(0);
  expect(((await (await page.request.get("/api/v1/me")).json()) as { tier: number }).tier).toBe(2);
});

test("someone with only a phone number reads a refused check on the limits page", async ({ page }) => {
  const contact = `+23480${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
  const username = newUsername();
  await createUser(page.request, contact, username);
  // The same names, another date of birth: a person checks it.
  const n = await ids(page.request, {}, { dob: "1975-06-14" });
  await page.goto("/settings/verify");
  await submitIds(page, n);
  await expect(page.getByTestId("verify-state")).toHaveText("We need a little longer to check.");
  await page.goto("/settings/limits");
  await expect(page.getByTestId("tier-2")).toContainText("Checking. The result will show here.");
  await expect(page.getByTestId("limits-refused")).toHaveCount(0);

  const sql = postgres(E2E_DB_URL, { max: 1, onnotice: () => {} });
  const [check] = await sql<{ id: string }[]>`select c.id from identity_checks c join users u on u.id = c.user_id where u.username = ${username} and c.pair_check_id is null`;
  await sql.end();
  expect((await page.request.post("/api/v1/_test/kyc/decide", { data: { checkId: check?.id, decision: "reject" } })).ok()).toBe(true);

  await page.reload();
  const refused = page.getByTestId("limits-refused");
  await expect(refused).toContainText("We couldn't verify your details.");
  await expect(refused).toContainText("We couldn't confirm that your BVN belongs to the person on your NIN, so your limits stay as they were.");
  await expect(refused.getByRole("link", { name: "support@settleme.cash" })).toHaveAttribute("href", "mailto:support@settleme.cash");
  await expect(page.getByTestId("tier-2").getByRole("link", { name: "Verify your NIN and BVN" })).toBeVisible();
});
