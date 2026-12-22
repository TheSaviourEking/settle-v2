import type { BrowserContext, Page } from "@playwright/test";
import { createECDH, randomBytes } from "node:crypto";
import postgres from "postgres";
import { BASE_URL, createUser, E2E_DB_URL, expect, ipHeaders, lastCode, newContact, newUsername, pay, SITE_URL, test, unique } from "./helpers";

// The full browser in its headless mode, not the headless shell: the shell refuses notifications whatever is granted.
test.use({ channel: "chromium" });

/** Set SHOTS_DIR to save the page and its failure states at phone and laptop width, light and dark. */
const SHOTS = process.env["SHOTS_DIR"];

/** Signs up through the API on the page's own context, so the page is signed in. */
async function signedIn(page: Page, contact: string = newContact()): Promise<void> {
  await createUser(page.request, contact, newUsername());
}
const newPhone = (): string => `+23480${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
const NO_EMAIL = "Your account doesn't have an email yet, so nothing is emailed to you. Some security notices still come by text message.";
/** Every read and save fails; a save may or may not have reached the API first. */
const ROUTE = "**/api/v1/notifications";

async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  const was = page.viewportSize();
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: width > 1000 ? 900 : 844 });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.screenshot({ path: `${SHOTS}/${name}-${width}-${scheme}.png` });
    }
  }
  if (was) await page.setViewportSize(was);
}

const toggle = (page: Page, name: string) => page.getByRole("switch", { name, exact: true });
const sideways = (page: Page): Promise<number> => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
const saved = async (page: Page) => (await page.request.get("/api/v1/notifications")).json();

test("opens from Settings; money and security are locked on; a switch is saved and stays", async ({ page }) => {
  await fakePushService(page.context());
  await signedIn(page);
  await page.goto("/settings");
  await page.getByRole("link", { name: /Notifications/ }).click();
  await expect(page.getByRole("heading", { name: "Notifications", exact: true })).toBeVisible();

  for (const name of ["Money", "Security"]) {
    await expect(toggle(page, name)).toBeChecked();
    await expect(toggle(page, name)).toBeDisabled();
  }
  for (const name of ["Requests", "Limits", "Monthly statement"]) await expect(toggle(page, name)).toBeChecked();
  // The five account switches, this device and the lock screen.
  await expect(page.getByRole("switch")).toHaveCount(7);
  await expect(page.getByText("When you reach your daily limit, or something would go over it. Devices with notifications on also hear when you're close.")).toBeVisible();

  // By keyboard: the switch keeps focus while it saves, so Space twice goes off and on again.
  await toggle(page, "Requests").focus();
  await page.keyboard.press("Space");
  await expect(toggle(page, "Requests")).not.toBeChecked();
  await expect(toggle(page, "Requests")).toHaveAttribute("aria-busy", "false");
  await expect(toggle(page, "Requests")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(toggle(page, "Requests")).toBeChecked();

  await toggle(page, "Limits").click();
  await expect(toggle(page, "Limits")).not.toBeChecked();
  await expect.poll(() => saved(page)).toMatchObject({ requests: true, limits: false, statement: true, hideAmounts: false, hasEmail: true });
  await page.reload();
  await expect(toggle(page, "Limits")).not.toBeChecked();
  await expect(toggle(page, "Requests")).toBeChecked();
});

test("a load that fails says so and can be retried", async ({ page }) => {
  await signedIn(page);
  await page.route("**/api/v1/notifications", (route) => route.abort());
  await page.goto("/settings/notifications");
  const main = page.getByRole("main");
  await expect(main.getByRole("alert")).toContainText("We couldn't reach Settle.");
  await expect(main.getByRole("switch")).toHaveCount(0);
  // By keyboard: while it keeps failing the button stays, with the focus.
  const retry = main.getByRole("button", { name: "Try again" });
  await retry.focus();
  const again = page.waitForEvent("requestfailed");
  await page.keyboard.press("Enter");
  await again;
  await expect(retry).toBeFocused();
  await page.unroute("**/api/v1/notifications");
  await page.keyboard.press("Enter");
  await expect(toggle(page, "Requests")).toBeChecked();
  await expect(toggle(page, "Requests")).toBeFocused();
  await expect(main.getByRole("alert")).toHaveCount(0);
});

test("a change that isn't saved doesn't move the switch, and can be retried", async ({ page }) => {
  await signedIn(page);
  await page.goto("/settings/notifications");
  await expect(toggle(page, "Requests")).toBeChecked();
  await page.route("**/api/v1/notifications", (route) => (route.request().method() === "PATCH" ? route.abort() : route.continue()));
  await toggle(page, "Requests").click();
  const main = page.getByRole("main");
  await expect(main.getByRole("alert")).toContainText("Requests wasn't saved.");
  await expect(toggle(page, "Requests")).toBeChecked();
  await page.unroute("**/api/v1/notifications");
  await main.getByRole("button", { name: "Try again" }).focus();
  await page.keyboard.press("Enter");
  await expect(toggle(page, "Requests")).not.toBeChecked();
  await expect(toggle(page, "Requests")).toBeFocused();
  await expect(main.getByRole("alert")).toHaveCount(0);
});

test("a change that was saved but never answered is shown as saved", async ({ page }) => {
  await signedIn(page);
  await page.goto("/settings/notifications");
  await expect(toggle(page, "Limits")).toBeChecked();
  // The request reaches the API; only the answer is lost.
  await page.route("**/api/v1/notifications", async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    await route.fetch();
    await route.abort();
  });
  await toggle(page, "Limits").click();
  await expect(toggle(page, "Limits")).not.toBeChecked();
  await expect(page.getByRole("main").getByRole("alert")).toHaveCount(0);
});

test("when neither the save nor the check is answered, it claims nothing and shows no switch", async ({ page }) => {
  await signedIn(page);
  await page.goto("/settings/notifications");
  await expect(toggle(page, "Requests")).toBeChecked();
  // The save reaches the API; its answer and the read that follows are both lost.
  await page.route(ROUTE, async (route) => {
    if (route.request().method() === "PATCH") await route.fetch();
    await route.abort();
  });
  await toggle(page, "Requests").click();
  const main = page.getByRole("main");
  await expect(main.getByRole("alert")).toHaveText("We couldn't check whether Requests was saved. Reload your settings to see.");
  await expect(main.getByText("wasn't saved")).toHaveCount(0);
  await expect(main.getByRole("switch")).toHaveCount(0);
  const reload = main.getByRole("button", { name: "Reload settings" });
  await expect(reload).toBeFocused();
  await shots(page, "notify-unknown");
  // A reload that also fails changes nothing, and keeps the focus.
  const failed = page.waitForEvent("requestfailed");
  await page.keyboard.press("Enter");
  await failed;
  await expect(reload).toBeFocused();
  await page.unroute(ROUTE);
  await page.keyboard.press("Enter");
  await expect(toggle(page, "Requests")).not.toBeChecked();
  await expect(toggle(page, "Requests")).toBeFocused();
  await expect(main.getByRole("alert")).toHaveCount(0);
});

test("a save that hangs shows that it is waiting, then ends without claiming either way", async ({ page }) => {
  await signedIn(page);
  await page.goto("/settings/notifications");
  await expect(toggle(page, "Requests")).toBeChecked();
  await page.route(ROUTE, (route) => (route.request().method() === "PATCH" ? undefined : route.continue()));
  await toggle(page, "Requests").click();
  const main = page.getByRole("main");
  await expect(main.getByRole("status")).toHaveText("Saving");
  // Every switch says it is waiting, not only the one pressed.
  for (const name of ["Requests", "Limits", "Monthly statement"]) await expect(toggle(page, name)).toHaveCSS("cursor", "progress");
  await expect(main.getByRole("alert")).toHaveText("We couldn't check whether Requests was saved. Reload your settings to see.", { timeout: 20_000 });
  await expect(main.getByRole("switch")).toHaveCount(0);
});

test("an account with no email is told these don't reach it", async ({ page }) => {
  await signedIn(page, newPhone());
  await page.goto("/settings/notifications");
  await expect(page.getByRole("main").getByText(NO_EMAIL)).toBeVisible();
  await shots(page, "notify-no-email");
});

test("fits 320 px, a phone and a laptop, light and dark", async ({ page }) => {
  await signedIn(page);
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: width > 1000 ? 900 : 844 });
      await page.goto("/settings/notifications");
      await expect(toggle(page, "Monthly statement")).toBeInViewport();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      expect(await sideways(page), `${scheme} at ${width}`).toBeLessThanOrEqual(0);
      if (SHOTS && width !== 320) await page.screenshot({ path: `${SHOTS}/notify-${width}-${scheme}.png` });
      await expect(page.getByText("doesn't have an email yet")).toHaveCount(0);
    }
  }
});

/**
 * A headless browser has no push service to subscribe with, and the suite sends nothing to one. So the page's
 * PushManager is replaced: a subscription is made up (a real push service's address shape) and kept in localStorage
 * with the key it was made with. How often the page asked is kept in a cookie, so clearing storage leaves it.
 * A headless browser also reports permission as refused, so the question is replaced too: unasked until the page
 * asks, then allowed. The context is granted the permission for real, so the service worker can show notifications.
 */
async function fakePushService(context: BrowserContext): Promise<string> {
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
      Object.defineProperty(Notification, "permission", { get: () => (asks() ? "granted" : "default") });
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
const asks = (page: Page): Promise<number> => page.evaluate(() => Number(/(?:^|; )e2e-asks=(\d+)/.exec(document.cookie)?.[1] ?? 0));
const kept = (page: Page): Promise<string | null> => page.evaluate(() => localStorage.getItem("settle.push"));
const endpointHere = (page: Page): Promise<string | null> =>
  page.evaluate(() => (JSON.parse(localStorage.getItem("e2e-push-subscription") ?? "null") as { endpoint: string } | null)?.endpoint ?? null);
const onThisDevice = (page: Page) => toggle(page, "On this device");

/** Shows the device part of the page in the screenshots. */
async function deviceShots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  const was = page.viewportSize();
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    for (const width of [390, 1440]) {
      // Tall enough on a phone for the whole page.
      await page.setViewportSize({ width, height: width > 1000 ? 900 : 1100 });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.screenshot({ path: `${SHOTS}/${name}-${width}-${scheme}.png` });
    }
  }
  if (was) await page.setViewportSize(was);
}

async function turnedOn(page: Page): Promise<void> {
  await page.goto("/settings/notifications");
  await expect(onThisDevice(page)).not.toBeChecked();
  await onThisDevice(page).click();
  await expect(onThisDevice(page)).toBeChecked();
}

test("this device is turned on and off, and off removes the subscription", async ({ page }) => {
  await fakePushService(page.context());
  await signedIn(page);
  await page.goto("/settings/notifications");
  await expect(page.getByRole("main").getByText("Get a notification when money arrives.")).toBeVisible();
  // At a laptop's width the list sits beside the page: it names this device only while push is on here.
  const row = page.getByRole("link", { name: /Notifications/ });
  await expect(row).toContainText("Email");
  await expect(row).not.toContainText("this device");
  // Nothing is asked or subscribed until the press.
  expect(await asks(page)).toBe(0);
  expect(await endpointHere(page)).toBeNull();
  await deviceShots(page, "notify-off");
  await turnedOn(page);
  await expect(row).toContainText("Email and this device");
  await expect(page.getByRole("main").getByText("You'll get a notification when money arrives.")).toBeVisible();
  expect(((await saved(page)) as { pushHere: string[] }).pushHere).toHaveLength(1);
  await deviceShots(page, "notify-on");
  await page.reload();
  await expect(onThisDevice(page)).toBeChecked();

  await onThisDevice(page).click();
  await expect(onThisDevice(page)).not.toBeChecked();
  await expect.poll(() => endpointHere(page)).toBeNull();
  expect(((await saved(page)) as { pushHere: string[] }).pushHere).toEqual([]);
  await expect(row).not.toContainText("this device");
});

test("a save that fails leaves this device off, and says so", async ({ page }) => {
  await fakePushService(page.context());
  await signedIn(page);
  await page.goto("/settings/notifications");
  await page.route("**/api/v1/notifications/push", (route) => route.abort());
  await onThisDevice(page).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("Notifications weren't turned on.");
  await expect(onThisDevice(page)).not.toBeChecked();
  await expect.poll(() => endpointHere(page)).toBeNull();
});

test("a refused permission says it is blocked", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(Notification, "permission", { get: () => "denied" }));
  await signedIn(page);
  await page.goto("/settings/notifications");
  await expect(page.getByRole("main").getByText("Blocked in this browser")).toBeVisible();
  await expect(page.getByRole("link", { name: /Notifications/ })).not.toContainText("this device");
  await expect(page.getByText(`Allow notifications for ${new URL(BASE_URL).host} in your browser's settings, then come back here.`)).toBeVisible();
  await expect(onThisDevice(page)).toHaveCount(0);
  await expect(toggle(page, "Hide amounts on the lock screen")).toBeVisible();
  await deviceShots(page, "notify-blocked");
});

test("an iPhone browser is told to add Settle to the home screen first", async ({ browser }) => {
  const context = await browser.newContext({
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    extraHTTPHeaders: ipHeaders(),
    baseURL: BASE_URL,
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  await signedIn(page);
  await page.goto("/settings/notifications");
  await expect(page.getByRole("main").getByText("Add Settle to your home screen first")).toBeVisible();
  await expect(onThisDevice(page)).toHaveCount(0);
  await deviceShots(page, "notify-iphone");
  await context.close();
});

test("where push isn't set up, the page offers none", async ({ page }) => {
  await signedIn(page);
  await page.route(ROUTE, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...((await response.json()) as object), pushKey: null } });
  });
  await page.goto("/settings/notifications");
  await expect(toggle(page, "Monthly statement")).toBeChecked();
  await expect(page.getByRole("switch")).toHaveCount(5);
  await expect(page.getByText("Notifications on this device")).toHaveCount(0);
  await expect(page.getByText("When you reach your daily limit, or something would go over it.", { exact: true })).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/notify-none-1440-light.png` });
  const answered = page.waitForResponse(ROUTE);
  await page.goto("/settings");
  await (await answered).finished();
  await expect(page.getByRole("link", { name: /Notifications/ })).toContainText("Email");
  await expect(page.getByRole("link", { name: /Notifications/ })).not.toContainText("this device");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

type Sent = { endpoint: string; title: string; body: string; url: string; tag: string };

/**
 * Takes what the worker handed its sender for this browser, gives it to the real service worker as a push event, as a
 * push service would, and presses it. Answers the notice and the address the worker asked to open.
 */
async function arriveAndPress(page: Page, endpoint: string | null): Promise<{ notice: Sent; opened: string[] }> {
  let sent: Sent | undefined;
  await expect
    .poll(async () => {
      const { pushes } = (await (await page.request.get("/api/v1/_test/pushes")).json()) as { pushes: Sent[] };
      sent = pushes.find((p) => p.endpoint === endpoint);
      return sent !== undefined;
    }, { timeout: 15_000 })
    .toBe(true);
  const notice = sent as Sent;
  const { title, body, url, tag } = notice;

  const cdp = await page.context().newCDPSession(page);
  let registrationId: string | undefined;
  cdp.on("ServiceWorker.workerRegistrationUpdated", (e) => {
    registrationId = e.registrations.find((r) => r.scopeURL.startsWith(BASE_URL) && !r.isDeleted)?.registrationId ?? registrationId;
  });
  await cdp.send("ServiceWorker.enable");
  await expect.poll(() => registrationId).toBeDefined();
  await cdp.send("ServiceWorker.deliverPushMessage", { origin: BASE_URL, registrationId: registrationId as string, data: JSON.stringify({ title, body, url, tag }) });
  const shown = () =>
    page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => ({ title: n.title, body: n.body, url: (n.data as { url: string }).url })));
  // Not at once: a look made while the notification is still being stored can leave the list empty for good.
  await page.waitForTimeout(1000);
  await expect.poll(shown).toEqual([{ title, body, url }]);

  // A press can't be made on the system's notification, and a made-up one may not open a window: the worker's
  // openWindow is replaced to record what it was asked for, and that address is then opened.
  const serviceWorker = page.context().serviceWorkers()[0] ?? (await page.context().waitForEvent("serviceworker"));
  const opened = await serviceWorker.evaluate(async () => {
    const scope = self as unknown as {
      clients: { openWindow: (url: string) => Promise<null>; matchAll: () => Promise<unknown[]> };
      registration: ServiceWorkerRegistration;
      dispatchEvent(e: Event): boolean;
    };
    const urls: string[] = [];
    scope.clients.openWindow = async (url) => (urls.push(url), null);
    scope.clients.matchAll = async () => [];
    const [notification] = await scope.registration.getNotifications();
    const Press = (self as unknown as { NotificationEvent: new (type: string, init: object) => Event }).NotificationEvent;
    scope.dispatchEvent(new Press("notificationclick", { notification }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    return urls;
  });
  return { notice, opened };
}

test("a request reaches the browser as a notification, and pressing it opens Requests", async ({ page, playwright }) => {
  await fakePushService(page.context());
  const ada = newUsername();
  await createUser(page.request, newContact(), ada);
  await turnedOn(page);
  const endpoint = await endpointHere(page);

  const bob = await playwright.request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  await createUser(bob, newContact(), newUsername());
  const made = await bob.post("/api/v1/links", { data: { amount: "25000000", note: "Prints", requestFrom: ada }, headers: { origin: BASE_URL } });
  expect(made.ok()).toBe(true);

  await bob.dispose();
  const { notice, opened } = await arriveAndPress(page, endpoint);
  expect(notice.url).toBe(`${BASE_URL}/requests`);
  expect(opened).toEqual([`${BASE_URL}/requests`]);
  await page.goto(opened[0] as string);
  await expect(page.getByRole("heading", { name: "Requests" })).toBeVisible();
});

test("a second person in the same browser never gets the first person's notifications", async ({ page }) => {
  await fakePushService(page.context());
  const ada = newUsername();
  await createUser(page.request, newContact(), ada);
  await turnedOn(page);

  const sql = postgres(E2E_DB_URL);
  const devicesOf = async (username: string) =>
    (await sql`select 1 from push_subscriptions p join users u on u.id = p.user_id where u.username = ${username}`).length;
  try {
    expect(await devicesOf(ada)).toBe(1);
    // Bob signs up in the same browser, with Ada never signed out.
    const bob = newUsername();
    await createUser(page.request, newContact(), bob);
    expect(await devicesOf(ada)).toBe(0);
    await page.goto("/settings/notifications");
    await expect(onThisDevice(page)).not.toBeChecked();
    // The browser drops the subscription Ada left.
    await expect.poll(() => endpointHere(page)).toBeNull();
    expect(await devicesOf(bob)).toBe(0);
  } finally {
    await sql.end();
  }
});

/** Signs a person who has an account in again, on the page's own context. */
async function signInAgain(page: Page, contact: string): Promise<void> {
  const headers = { origin: BASE_URL };
  expect((await page.request.post("/api/v1/auth/code", { data: { contact }, headers })).ok()).toBe(true);
  const code = await lastCode(page.request, contact);
  expect((await page.request.post("/api/v1/auth/verify", { data: { contact, code }, headers })).ok()).toBe(true);
}

/** Sessions, and what is saved for them, read and ended in the database. */
async function database() {
  const sql = postgres(E2E_DB_URL);
  return {
    expire: (username: string) => sql`update sessions set expires_at = now() - interval '1 minute' where user_id = (select id from users where username = ${username})`,
    /** Devices registered for a sign-in of theirs that still stands. */
    liveDevices: async (username: string): Promise<number> =>
      (await sql`select 1 from push_subscriptions p join sessions s on s.id = p.session_id join users u on u.id = p.user_id
        where u.username = ${username} and s.revoked_at is null and s.expires_at > now()`).length,
    end: () => sql.end(),
  };
}

/** A person with push turned on in this browser. */
async function withPushOn(page: Page): Promise<{ username: string; contact: string }> {
  await fakePushService(page.context());
  const who = { username: newUsername(), contact: newContact() };
  await createUser(page.request, who.contact, who.username);
  await turnedOn(page);
  return who;
}

test("the same person signing in again after their session expired gets notifications back, unasked", async ({ page }) => {
  const ada = await withPushOn(page);
  const db = await database();
  try {
    // What the browser keeps tells nothing about who it is.
    const mark = (await kept(page)) as string;
    expect(mark).toMatch(/^[A-Za-z0-9_-]{43}$/);
    for (const known of [ada.username, ada.contact.split("@")[0] as string]) expect(mark).not.toContain(known);
    await db.expire(ada.username);
    await page.goto("/settings/notifications");
    await expect(page).toHaveURL(/\/signin/);
    expect(await db.liveDevices(ada.username)).toBe(0);

    await signInAgain(page, ada.contact);
    await page.goto("/home");
    await expect.poll(() => db.liveDevices(ada.username)).toBe(1);
    await page.goto("/settings/notifications");
    await expect(onThisDevice(page)).toBeChecked();
    expect(await asks(page)).toBe(1);
  } finally {
    await db.end();
  }
});

test("another person signing in there is never registered", async ({ page }) => {
  const ada = await withPushOn(page);
  const db = await database();
  try {
    await db.expire(ada.username);
    const bob = newUsername();
    await createUser(page.request, newContact(), bob);
    await page.goto("/home");
    await page.goto("/settings/notifications");
    await expect(onThisDevice(page)).not.toBeChecked();
    await expect.poll(() => endpointHere(page)).toBeNull();
    expect(await db.liveDevices(bob)).toBe(0);
    expect(await db.liveDevices(ada.username)).toBe(0);
    // Ada's choice is still hers when she comes back.
    await signInAgain(page, ada.contact);
    await page.goto("/settings/notifications");
    await expect(onThisDevice(page)).toBeChecked();
    expect(await db.liveDevices(bob)).toBe(0);
  } finally {
    await db.end();
  }
});

test("after switching off, signing in again turns nothing on", async ({ page }) => {
  const ada = await withPushOn(page);
  const db = await database();
  try {
    await onThisDevice(page).click();
    await expect(onThisDevice(page)).not.toBeChecked();
    expect(await kept(page)).toBeNull();
    await db.expire(ada.username);
    await signInAgain(page, ada.contact);
    await page.goto("/settings/notifications");
    await expect(onThisDevice(page)).not.toBeChecked();
    expect(await endpointHere(page)).toBeNull();
    expect(await db.liveDevices(ada.username)).toBe(0);
  } finally {
    await db.end();
  }
});

test("after signing out on purpose, signing in again turns nothing on", async ({ page }) => {
  const ada = await withPushOn(page);
  const db = await database();
  try {
    expect(await page.evaluate(async () => (await fetch("/api/v1/auth/signout", { method: "POST" })).status)).toBe(200);
    await expect.poll(() => kept(page)).toBeNull();
    await signInAgain(page, ada.contact);
    await page.goto("/settings/notifications");
    await expect(onThisDevice(page)).not.toBeChecked();
    expect(await db.liveDevices(ada.username)).toBe(0);
  } finally {
    await db.end();
  }
});

test("the service worker and manifest are served as they are, on both addresses, and the worker is never cached", async ({ request }) => {
  for (const origin of [BASE_URL, SITE_URL]) {
    for (const path of ["/sw.js", "/manifest.webmanifest", "/icon-192.png", "/apple-touch-icon.png"]) {
      const res = await request.get(`${origin}${path}`, { maxRedirects: 0 });
      expect(res.status(), `${origin}${path}`).toBe(200);
      if (path === "/sw.js") expect(res.headers()["cache-control"]).toContain("no-cache");
    }
  }
});

test("a payment to a link reaches the browser as a notification, and pressing it opens the receipt", async ({ page }) => {
  await fakePushService(page.context());
  const ada = newUsername();
  await createUser(page.request, newContact(), ada);
  await turnedOn(page);
  const endpoint = await endpointHere(page);
  await pay(page, ada, "Hans Becker", "40000000");

  const { notice, opened } = await arriveAndPress(page, endpoint);
  expect(notice.title).toBe("Hans Becker paid you $40.00");
  expect(notice.url).toMatch(new RegExp(`^${BASE_URL}/r/`));
  expect(opened).toEqual([notice.url]);
  // Receipts live on the site: the app's address sends the press on.
  await page.goto(opened[0] as string);
  await expect(page).toHaveURL(`${SITE_URL}${new URL(notice.url).pathname}`);
  await expect(page.getByRole("main")).toContainText("Hans Becker");
});
