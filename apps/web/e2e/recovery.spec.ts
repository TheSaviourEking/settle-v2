import type { APIRequestContext, Browser, Page } from "@playwright/test";
import postgres from "postgres";
import { BANK, BASE_URL, createUser, E2E_DB_URL, expect, ipHeaders, lastCode, newContact, newUsername, ownAccountNumber, pay, test } from "./helpers";

// Account recovery (/recover) and "It wasn't me" (/not-me), through the screens. Every account here signs up with a
// bank account only it holds: recovery finds the account by its bank account, and only when one account holds it.

const HUNDRED = "100000000";
const ORIGIN = { origin: BASE_URL };
const SAFE = "Your money is safe.";
const NO_MATCH = "We couldn't match these details to a Settle account. Check the bank account and number, or use a photo of your ID. Wait a minute before you try again.";
/** The fake bank's account holder, as an ID would name her. */
const ADA = { first: "Ada", middle: null, last: "Okonkwo" };

/** A real PNG (an 8×8 grey square): the page decodes and re-encodes it as a JPEG before it is sent. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAD0lEQVR4nGOowAEYhpYEACrVWgFd/AL1AAAAAElFTkSuQmCC", "base64");
const photo = (name: string) => ({ name, mimeType: "image/png", buffer: PNG });

/** A fresh 11-digit number: IDs are claimed by one account, and one ending 99 makes the fake answer "unknown". */
function idNumber(): string {
  for (;;) {
    const n = `${Math.floor(1 + Math.random() * 9)}${Array.from({ length: 10 }, () => Math.floor(Math.random() * 10)).join("")}`;
    if (!n.endsWith("99")) return n;
  }
}

async function setIdentity(request: APIRequestContext, kind: "nin" | "bvn", number: string): Promise<void> {
  expect((await request.post("/api/v1/_test/kyc/identity", { data: { kind, number, name: ADA } })).ok()).toBe(true);
}

interface Member {
  contact: string;
  username: string;
  account: string;
  /** The sign-up code, already used: a later sign-in waits for a newer one. */
  used: string;
  nin: string;
  bvn: string;
}

/**
 * A user on their own bank account, then signed out on `page`: they lost their email. `ids` "both" verifies a NIN and
 * a BVN first (Tier 2, through the real check); "none" leaves no ID stored, with a NIN the fake knows by the bank
 * account's name. `funded` pays them $100 first, so Cash out would open if nothing held it.
 */
async function member(page: Page, opts: { ids: "both" | "none"; funded?: boolean }): Promise<Member> {
  const m = { contact: newContact(), username: newUsername(), account: ownAccountNumber(), nin: idNumber(), bvn: idNumber(), used: "" };
  m.used = await createUser(page.request, m.contact, m.username, m.account);
  await setIdentity(page.request, "nin", m.nin);
  if (opts.ids === "both") {
    await setIdentity(page.request, "bvn", m.bvn);
    const verified = await page.request.post("/api/v1/verify/id", { data: { nin: m.nin, bvn: m.bvn }, headers: ORIGIN });
    expect(await verified.json()).toEqual({ tier: 2 });
  }
  if (opts.funded) {
    await pay(page, m.username, "Hans Becker", HUNDRED);
    await page.goto("/home");
    await expect(page.getByRole("main").getByRole("link", { name: "Cash out" })).toBeVisible({ timeout: 20_000 });
  }
  await page.context().clearCookies();
  return m;
}

/** From the sign-in screen to the ID step: start, then the bank account. */
async function toIdStep(page: Page, account: string): Promise<void> {
  await page.goto("/signin");
  await page.getByRole("link", { name: "Lost your phone or email?" }).click();
  await expect(page).toHaveURL(/\/recover$/);
  await expect(page.getByRole("heading", { name: "Can't get your code?" })).toBeVisible();
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Your bank account" })).toBeVisible();
  await page.getByLabel("Bank").selectOption({ label: BANK.name });
  await page.getByLabel("Account number").fill(account);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Confirm it's you" })).toBeVisible();
}

/** The new email, then the code sent to it. Answers that code, so a later sign-in can wait for a newer one. */
async function newEmailStep(page: Page, email: string): Promise<string> {
  await expect(page.getByRole("heading", { name: "Your new email or phone" })).toBeVisible();
  await page.getByLabel("New email").fill(email);
  await page.getByRole("button", { name: "Send code" }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  await expect(page.getByText(`We sent a 6-digit code to ${email}.`)).toBeVisible();
  const code = await lastCode(page.request, email);
  await page.getByLabel("6-digit code").fill(code);
  await page.getByRole("button", { name: "Continue" }).click();
  return code;
}

/** The held screen after a recovery with a session: the unlock time from /me, and the email typed on this page. */
async function expectHeld(page: Page, email: string): Promise<void> {
  await expect(page.getByText("You're back in, Ada Okonkwo.")).toBeVisible();
  await expect(page.getByTestId("held-line")).toHaveText(/^Your money is safe\. Cash-outs and sends unlock at \d{2}:\d{2} tomorrow\.$/);
  await expect(page.getByText("Getting paid", { exact: true })).toBeVisible();
  await expect(page.getByText(email)).toBeVisible();
}

/** Home and Cash out both say the money is held, and neither lets a cash-out start. */
async function expectNoCashOut(page: Page): Promise<void> {
  await page.getByRole("link", { name: "Go to your dollars" }).click();
  await expect(page).toHaveURL(/\/home$/);
  const banner = page.getByTestId("locked-banner");
  await expect(banner).toContainText("Your money is safe.");
  await expect(banner).toContainText(/Cash-outs and sends unlock at \d{2}:\d{2} tomorrow, a day after your sign-in details changed\./);
  await expect(page.getByRole("main").getByRole("button", { name: "Cash out" })).toBeDisabled();
  await expect(page.getByRole("main").getByRole("link", { name: "Cash out" })).toHaveCount(0);
  await expect(page.getByTestId("balance").getByRole("img", { name: "$100.00" })).toBeVisible();
  await page.goto("/cash-out");
  await expect(page.getByTestId("locked-banner")).toBeVisible();
  await page.getByLabel("Amount").fill("20");
  await expect(page.getByRole("button", { name: "Review" })).toBeDisabled();
}

/** A recovery by NIN through the screens: it ends on the held screen, with a session for the new email. */
async function recoverByNin(page: Page, m: Member, email: string): Promise<void> {
  await toIdStep(page, m.account);
  await page.getByLabel("NIN").fill(m.nin);
  await page.getByRole("button", { name: "Check" }).click();
  await newEmailStep(page, email);
  await expectHeld(page, email);
}

/** The "It wasn't me" link the old email was sent when the recovery finished (the fake notifier's record). */
async function notMeLink(oldEmail: string): Promise<string> {
  const sql = postgres(E2E_DB_URL, { max: 1, onnotice: () => {} });
  try {
    let token = "";
    await expect
      .poll(
        async () => {
          const [row] = await sql<{ token: string | null }[]>`
            select value -> 'data' ->> 'token' as token from fake.kv
            where ns = 'notifier' and value ->> 'to' = ${oldEmail} and value ->> 'template' = 'contact_changed'
            order by seq desc limit 1`;
          token = row?.token ?? "";
          return token.length;
        },
        { timeout: 20_000 },
      )
      .toBeGreaterThan(0);
    return `/not-me?t=${encodeURIComponent(token)}`;
  } finally {
    await sql.end();
  }
}

/** A browser of the old email's owner: no session, its own address. */
async function ownerPage(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  return ctx.newPage();
}

test("a user recovers with bank and BVN, lands on the held screen and cannot cash out", async ({ page }) => {
  test.setTimeout(120_000);
  const m = await member(page, { ids: "both", funded: true });
  const email = newContact();

  await toIdStep(page, m.account);
  // The NIN is asked first; the person picks the BVN instead. Only the stored BVN is compared, with no lookup (R10).
  await page.getByRole("button", { name: "BVN" }).click();
  await expect(page.getByRole("button", { name: "BVN" })).toHaveAttribute("aria-pressed", "true");
  await page.getByLabel("BVN").fill(m.bvn);
  await page.getByRole("button", { name: "Check" }).click();
  await newEmailStep(page, email);

  await expectHeld(page, email);
  await expectNoCashOut(page);
});

test("a user with no stored ID recovers with bank and NIN, lands on the held screen and cannot cash out", async ({ page }) => {
  test.setTimeout(120_000);
  const m = await member(page, { ids: "none", funded: true });
  const email = newContact();

  // In through "Can't get your code?" on the code step this time.
  await page.goto("/signin");
  await page.getByLabel("Email").fill(m.contact);
  await page.getByRole("button", { name: "Send me a code" }).click();
  await page.getByRole("link", { name: "Can't get your code?" }).click();
  await expect(page.getByRole("heading", { name: "Can't get your code?" })).toBeVisible();
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await page.getByLabel("Bank").selectOption({ label: BANK.name });
  await page.getByLabel("Account number").fill(m.account);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Confirm it's you" })).toBeVisible();
  await expect(page.getByText("Use the NIN or BVN you verified with. If you never verified one, use your NIN.")).toBeVisible();
  await page.getByLabel("NIN").fill(m.nin);
  await page.getByRole("button", { name: "Check" }).click();
  await newEmailStep(page, email);

  await expectHeld(page, email);
  await expectNoCashOut(page);
});

test("a wrong BVN three times ends the attempt", async ({ page }) => {
  test.setTimeout(90_000);
  const m = await member(page, { ids: "both" });
  await toIdStep(page, m.account);
  await page.getByRole("button", { name: "BVN" }).click();
  const field = page.getByLabel("BVN");
  const check = page.getByRole("button", { name: "Check" });
  const wrong = idNumber();

  // Tries left are counted from the refusals this page has seen. A try within the minute is refused too, and counts.
  await field.fill(wrong);
  await check.click();
  await expect(page.getByRole("alert").filter({ hasText: NO_MATCH })).toHaveText(`${NO_MATCH} 2 tries left. ${SAFE}`);
  await expect(check).toBeEnabled();
  await check.click();
  await expect(page.getByRole("alert").filter({ hasText: NO_MATCH })).toHaveText(`${NO_MATCH} 1 try left. ${SAFE}`);
  await expect(check).toBeEnabled();
  await check.click();

  await expect(page.getByRole("heading", { name: "For your safety, this attempt has ended." })).toBeVisible();
  await expect(page.getByText("Start again with a photo of your ID, or try your number again tomorrow. Your money is safe.")).toBeVisible();
  await expect(page.getByLabel("BVN")).toHaveCount(0);
  // The attempt is gone: the API says so, and Start again is a new attempt at the bank form.
  const status = await page.request.get("/api/v1/recovery");
  expect(status.status()).toBe(410);
  expect(((await status.json()) as { error: { code: string } }).error.code).toBe("RECOVERY_EXPIRED");
  await page.getByRole("button", { name: "Start again" }).click();
  await expect(page.getByRole("heading", { name: "Your bank account" })).toBeVisible();
  // A new attempt has no step yet; the fake identity provider reads the name on a photo, so the photo route is offered.
  expect(await (await page.request.get("/api/v1/recovery")).json()).toEqual({ photo: true });
});

test("photo recovery waits, then the user can sign in with the new email after kyc:decide approve", async ({ page }) => {
  test.setTimeout(120_000);
  const m = await member(page, { ids: "none" });
  const email = newContact();

  await toIdStep(page, m.account);
  await page.getByRole("button", { name: "Use a photo of my ID instead" }).click();
  await expect(page.getByRole("heading", { name: "A photo of your ID" })).toBeVisible();
  const send = page.getByRole("button", { name: "Send for checking" });
  await expect(send).toBeDisabled();
  await page.locator("#cap-front").setInputFiles(photo("front.png"));
  await expect(page.getByRole("img", { name: "Front of your ID, taken" })).toBeVisible();
  await page.locator("#cap-selfie").setInputFiles(photo("selfie.png"));
  await expect(page.getByRole("img", { name: "A selfie, taken" })).toBeVisible();
  await expect(send).toBeEnabled();
  await send.click();
  await expect(page.getByRole("heading", { name: "Sent for checking." })).toBeVisible();
  // The attempt has moved on: Back is now Start again.
  await expect(page.getByRole("button", { name: "Start again" })).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();
  const recoveryCode = await newEmailStep(page, email);

  // Waiting, in the photo route's words, to the email typed on this page, masked.
  await expect(page.getByRole("heading", { name: "We're checking your ID." })).toBeVisible();
  await expect(
    page.getByText("Most are done within a day. We'll message a···@example.com when you're back in. If you haven't heard from us by this time tomorrow, email support@settleme.cash."),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "support@settleme.cash" })).toHaveAttribute("href", "mailto:support@settleme.cash");
  // A reload can't tell the route: the route-neutral words, with no time.
  await page.reload();
  await expect(page.getByRole("heading", { name: "We're checking your account." })).toBeVisible();
  await expect(page.getByText(/We'll message your new email or phone when you're back in\./)).toBeVisible();
  await expect(page.getByText("Most are done within a day")).toHaveCount(0);

  // A person approves the document: the check id is the fake's document reference less its "doc_".
  const sql = postgres(E2E_DB_URL, { max: 1, onnotice: () => {} });
  let checkId = "";
  try {
    const [check] = await sql<{ id: string }[]>`
      select c.id from identity_checks c join users u on u.id = c.user_id
      where u.username = ${m.username} and c.purpose = 'recovery' and c.kind = 'document' and c.status = 'pending'`;
    checkId = check?.id ?? "";
    const [doc] = await sql<{ key: string }[]>`select key from fake.kv where ns = 'kyc' and key = ${`doc:doc_${checkId}`}`;
    expect(doc?.key).toBe(`doc:doc_${checkId}`);
  } finally {
    await sql.end();
  }
  const decided = await page.request.post("/api/v1/_test/kyc/decide", { data: { checkId, decision: "approve" } });
  expect(decided.ok()).toBe(true);

  // The recovery finished without this page: it has no session, so it says sign in, with no times and no contact.
  await page.reload();
  await expect(page.getByText("Sign in with your new email or phone.")).toBeVisible();
  await expect(page.getByText(/unlock at/)).toHaveCount(0);
  await expect(page.getByText(email)).toHaveCount(0);
  await page.getByRole("link", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/signin$/);
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Send me a code" }).click();
  await page.getByLabel("6-digit code").fill(await lastCode(page.request, email, recoveryCode));
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/home$/);
  await expect(page.getByRole("heading", { name: "Ada Okonkwo" })).toBeVisible();
  await expect(page.getByTestId("locked-banner")).toBeVisible();
});

test("the old email's not-me link freezes the account and signs out the new session", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const m = await member(page, { ids: "none" });
  await recoverByNin(page, m, newContact());
  const link = await notMeLink(m.contact);

  // The owner opens the link from the old email, on another device.
  const owner = await ownerPage(browser);
  await owner.goto(link);
  await expect(owner.getByRole("heading", { name: "Stop this change?" })).toBeVisible();
  // The token leaves the address bar and history once read; the page still holds it for the press.
  await expect(owner).toHaveURL(/\/not-me$/);
  await owner.getByRole("button", { name: "Stop it" }).click();
  await expect(owner.getByRole("heading", { name: "We've stopped it. Your money is safe." })).toBeVisible();
  await expect(owner.getByText("Thank you for telling us.")).toBeVisible();

  // The session the recovery made is gone.
  await page.goto("/home");
  await expect(page).toHaveURL(/\/signin$/);
  // The old email is back, and money can't leave while we check.
  await page.getByLabel("Email").fill(m.contact);
  await page.getByRole("button", { name: "Send me a code" }).click();
  await page.getByLabel("6-digit code").fill(await lastCode(page.request, m.contact, m.used));
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/home$/);
  await expect(page.getByTestId("frozen-banner")).toContainText("Money can't leave your account while we check something.");
  await owner.context().close();
});

test("opening the not-me link twice shows already handled", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const m = await member(page, { ids: "none" });
  await recoverByNin(page, m, newContact());
  const link = await notMeLink(m.contact);

  // Two tabs open on the live link: the second press finds it used (NOT_ME_USED, detail.state "used").
  const owner = await ownerPage(browser);
  const other = await owner.context().newPage();
  await owner.goto(link);
  await other.goto(link);
  await expect(owner.getByRole("button", { name: "Stop it" })).toBeVisible();
  await expect(other.getByRole("button", { name: "Stop it" })).toBeVisible();
  await owner.getByRole("button", { name: "Stop it" }).click();
  await expect(owner.getByRole("heading", { name: "We've stopped it. Your money is safe." })).toBeVisible();
  await other.getByRole("button", { name: "Stop it" }).click();
  await expect(other.getByRole("heading", { name: "This was already handled. Your money is safe." })).toBeVisible();

  // Opened again: already handled, and nothing to press.
  await owner.goto(link);
  await expect(owner.getByRole("heading", { name: "This was already handled. Your money is safe." })).toBeVisible();
  await expect(owner.getByText("Someone already used this link to stop the change.")).toBeVisible();
  await expect(owner.getByRole("link", { name: "support@settleme.cash" })).toHaveAttribute("href", "mailto:support@settleme.cash");
  await expect(owner.getByRole("button", { name: "Stop it" })).toHaveCount(0);
  await owner.context().close();
});

test("an expired not-me link shows the expired view", async ({ page }) => {
  // A link the API doesn't know answers as expired, as one past its 30 days does.
  const token = Array.from({ length: 43 }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"[Math.floor(Math.random() * 64)]).join("");
  await page.goto(`/not-me?t=${token}`);
  await expect(page.getByRole("heading", { name: "This link has expired." })).toBeVisible();
  await expect(page.getByRole("link", { name: "contact us" })).toHaveAttribute("href", "mailto:support@settleme.cash");
  await expect(page.getByRole("link", { name: "Email support@settleme.cash" })).toHaveAttribute("href", "mailto:support@settleme.cash");
  await expect(page.getByRole("button", { name: "Stop it" })).toHaveCount(0);
  // Without any token, the same.
  await page.goto("/not-me");
  await expect(page.getByRole("heading", { name: "This link has expired." })).toBeVisible();
});
