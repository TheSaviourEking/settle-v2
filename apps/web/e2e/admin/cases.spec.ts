import type { AdminPage, AuditRowView, ComplianceCaseRow } from "@settle/contracts";
import type { APIRequestContext, Browser } from "@playwright/test";
import postgres from "postgres";
import { BANK, BASE_URL, createUser, E2E_DB_URL, expect, ipHeaders, lastCode, newContact, newUsername, ownAccountNumber, test } from "../helpers";
import { confirmWith, freshAdmin } from "./admins";

const ORIGIN = { origin: BASE_URL };
/** The fake bank's account holder, as an ID would name her. */
const ADA = { first: "Ada", middle: null, last: "Okonkwo" };

/** A fresh 11-digit number: IDs are claimed by one account, and one ending 99 makes the fake answer "unknown". */
function idNumber(): string {
  for (;;) {
    const n = `${Math.floor(1 + Math.random() * 9)}${Array.from({ length: 10 }, () => Math.floor(Math.random() * 10)).join("")}`;
    if (!n.endsWith("99")) return n;
  }
}

/** A browser of its own (its own address and cookies), for one person's requests. */
async function person(browser: Browser): Promise<APIRequestContext> {
  const ctx = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  return ctx.request;
}

/** Account recovery through the api, by NIN: the bank account, the NIN, the new email and its code. A new contact change. */
async function recover(browser: Browser, account: string, nin: string, email: string): Promise<void> {
  const r = await person(browser);
  expect((await r.post("/api/v1/recovery/start", { headers: ORIGIN })).ok()).toBe(true);
  const bank = await r.post("/api/v1/recovery/bank", { data: { bankCode: BANK.code, accountNumber: account }, headers: ORIGIN });
  expect(bank.ok(), await bank.text()).toBe(true);
  const id = await r.post("/api/v1/recovery/identity", { data: { kind: "nin", number: nin }, headers: ORIGIN });
  expect(id.ok(), await id.text()).toBe(true);
  expect((await r.post("/api/v1/recovery/contact", { data: { contact: email }, headers: ORIGIN })).ok()).toBe(true);
  const verify = await r.post("/api/v1/recovery/verify", { data: { code: await lastCode(r, email) }, headers: ORIGIN });
  expect(verify.ok(), await verify.text()).toBe(true);
}

/** The "It wasn't me" token the old contact was sent when its change was made (the fake notifier's record). */
async function notMeToken(oldEmail: string): Promise<string> {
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
    return token;
  } finally {
    await sql.end();
  }
}

test("a not_me case refused for a live chain shows the lines and an owner confirms contacts", async ({ browser }) => {
  test.setTimeout(240_000);
  // Ada signs up on a bank account only she holds; her NIN is known to the fake by the bank account's name.
  const first = newContact();
  const username = newUsername();
  const account = ownAccountNumber();
  const nin = idNumber();
  const me = await person(browser);
  await createUser(me, first, username, account);
  expect((await me.post("/api/v1/_test/kyc/identity", { data: { kind: "nin", number: nin, name: ADA } })).ok()).toBe(true);

  // Two recoveries: change A moves her to a second email, change B to a third. Recovery allows one ID try a minute.
  const second = newContact();
  const third = newContact();
  await recover(browser, account, nin, second);
  // A recovery made while the last one's hold (a day) is on waits for review: end that hold now, as tomorrow would.
  const sql = postgres(E2E_DB_URL, { max: 1, onnotice: () => {} });
  try {
    await sql`update contact_changes set hold_until = now() where user_id = (select id from users where username = ${username})`;
  } finally {
    await sql.end();
  }
  await new Promise((r) => setTimeout(r, 61_000));
  await recover(browser, account, nin, third);

  // "It wasn't me" from the second email stops change B: the account is frozen, and change A is still live.
  const stop = await (await person(browser)).post("/api/v1/not-me", { data: { token: await notMeToken(second) }, headers: ORIGIN });
  expect(stop.ok(), await stop.text()).toBe(true);

  const owner = await freshAdmin(browser, "owner", "Olu Cases");
  const open = (await (await owner.request.get("/api/admin/v1/cases?status=open")).json()) as AdminPage<ComplianceCaseRow>;
  let row = open.items.find((c) => c.userName === username && c.kind === "not_me");
  for (let cursor = open.nextCursor; !row && cursor; ) {
    const next = (await (await owner.request.get(`/api/admin/v1/cases?status=open&cursor=${cursor}`)).json()) as AdminPage<ComplianceCaseRow>;
    row = next.items.find((c) => c.userName === username && c.kind === "not_me");
    cursor = next.nextCursor;
  }
  if (!row) throw new Error("no not_me case opened");

  // Operations sees the case and the chain, but not "Confirm contacts".
  const ops = await freshAdmin(browser, "operations", "Ope Cases");
  await ops.goto(`/admin/cases?case=${row.id}`);
  const opsDrawer = ops.getByRole("dialog");
  await expect(opsDrawer.getByRole("group", { name: "Chain check" })).toContainText("verdict: refused (a)");
  await expect(opsDrawer.getByText("Only an Owner confirms contacts.")).toBeVisible();
  await expect(opsDrawer.getByRole("button", { name: "Keep current contacts" })).toHaveCount(0);
  await expect(opsDrawer.getByRole("button", { name: "Unfreeze" })).toBeDisabled();

  // The Owner sees the chain check's lines verbatim: the live change A, the undone change B and the verdict.
  await owner.goto("/admin/cases");
  await expect(owner.getByRole("heading", { name: "Compliance cases" })).toBeVisible();
  await owner.goto(`/admin/cases?case=${row.id}`);
  const drawer = owner.getByRole("dialog");
  const lines = drawer.getByRole("group", { name: "Chain check" });
  await expect(lines).toContainText(/change \S+ made \S+ live new email/);
  await expect(lines).toContainText(/change \S+ made \S+ undone \S+ new email/);
  await expect(lines).toContainText("verdict: refused (a): 1 change(s) still live (listed above); the owner presses these links, newest first, then run this again");
  await expect(drawer.getByText("Unfreeze needs a clean chain check.", { exact: false })).toBeVisible();

  // Restoring says which contacts the account gets back, and shows no contact it can't show.
  await drawer.getByRole("button", { name: /^Restore the contacts as they were before change / }).first().click();
  const restore = drawer.getByRole("group", { name: /^Restore the contacts as they were before change \S+\?$/ });
  await expect(restore).toContainText(/The account's contacts go back to how they were before change \S+\. Every device is signed out, held recoveries end and the account is unfrozen\./);
  await expect(restore).not.toContainText("new email");
  await restore.getByRole("button", { name: "Cancel" }).click();

  // After calling her, the Owner keeps the current contacts: the account is unfrozen and the case closes.
  const reason = "Called the owner, who confirmed the current contacts";
  await drawer.getByRole("button", { name: "Keep current contacts" }).click();
  const confirm = drawer.getByRole("group", { name: "Keep the contacts as they are now?" });
  await expect(confirm).toContainText("The account keeps the contacts it has now. Every device is signed out, held recoveries end and the account is unfrozen.");
  await confirmWith(confirm, reason, "Keep current contacts");
  await expect(owner.getByRole("status")).toHaveText("Contacts kept and account unfrozen");
  await owner.goto(`/admin/users/${username}`);
  await expect(owner.locator(".uhead .chip").first()).toHaveText("Active");

  // The audit log shows exactly two rows for it, written by the one request: confirming contacts, then unfreezing.
  const audit = (await (await owner.request.get("/api/admin/v1/audit?category=USR")).json()) as AdminPage<AuditRowView>;
  // Newest first: this Owner's row is the first by that name.
  const confirmed = audit.items.find((r) => r.action === "contacts:confirm" && "name" in r.who && r.who.name === "Olu Cases");
  expect(confirmed?.reason).toContain(reason);
  const same = audit.items.filter((r) => r.requestId === confirmed?.requestId).map((r) => r.action);
  expect(same.sort()).toEqual(["contacts:confirm", "unfreeze"]);
});
