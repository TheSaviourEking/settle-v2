import type { AdminPage, AdminUserDetail, ReconCaseRow, ReconRunView } from "@settle/contracts";
import type { Browser, Page } from "@playwright/test";
import postgres from "postgres";
import { BASE_URL, createUser, E2E_DB_URL, expect, ipHeaders, newContact, newUsername, pay, test } from "../helpers";
import { confirmWith, freshAdmin } from "./admins";

// Reconciliation and adjustments in the console, on the fake chain. Every funded wallet reads its balance from the
// fake chain, derived from its recorded transfers, so it matches the ledger; a wallet is made short with the fake-only
// `_test/chain/balance`. A case opens when a run sees the same difference twice, so "Run now" is pressed until two
// runs that started after the wallets were set have finished (each starts within 30 s).
test.describe.configure({ mode: "serial" });

const FIFTY = "50000000";
/** Funded and left alone; short by $30.00; short by $5.00; over by $10.00. */
const users = { fine: "", short: "", other: "", surplus: "" };
const cases = { short: "", other: "", surplus: "" };
/** Operations, signed in once for every test here (its passkey checks again when sudo lapses). */
let ops: Page;

async function funded(browser: Browser): Promise<string> {
  const ctx = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  const page = await ctx.newPage();
  const username = newUsername();
  await createUser(page.request, newContact(), username);
  await pay(page, username, "Hans Becker", FIFTY);
  await ctx.close();
  return username;
}

const userView = async (page: Page, username: string): Promise<AdminUserDetail> => (await (await page.request.get(`/api/admin/v1/users/${username}`)).json()) as AdminUserDetail;

/** The open cases (open or escalated) about the user, from every page. */
async function openCasesOf(page: Page, username: string): Promise<ReconCaseRow[]> {
  const found: ReconCaseRow[] = [];
  for (const status of ["open", "escalated"]) {
    for (let cursor: string | null = ""; cursor !== null; ) {
      const p = (await (await page.request.get(`/api/admin/v1/recon/cases?status=${status}${cursor ? `&cursor=${cursor}` : ""}`)).json()) as AdminPage<ReconCaseRow>;
      found.push(...p.items.filter((c) => c.userName === username));
      cursor = p.nextCursor;
    }
  }
  return found;
}

/** Presses "Run now" (with a reason) and waits for that run, or the one already under way, to finish. */
async function runNow(page: Page): Promise<void> {
  await page.goto("/admin/recon");
  await expect(page.getByRole("heading", { name: "Reconciliation" })).toBeVisible();
  const run = page.locator(".ph").getByRole("button", { name: "Run now" });
  await expect(run).toBeEnabled({ timeout: 120_000 });
  await run.click();
  const confirm = page.getByRole("group", { name: "Run reconciliation now?" });
  await confirmWith(confirm, "Checking the wallets after a test transfer", "Run now");
  // While it is requested or running, the button shows the run in progress.
  await expect(page.locator(".ph").getByRole("button", { name: /^(Run requested|Running)/ })).toBeDisabled();
  await expect(run).toBeEnabled({ timeout: 120_000 });
}

/** Runs until two runs that started after `since` have finished. */
async function runTwiceAfter(page: Page, since: Date): Promise<void> {
  for (let i = 0; i < 4; i++) {
    const runs = (await (await page.request.get("/api/admin/v1/recon/runs")).json()) as AdminPage<ReconRunView>;
    const after = runs.items.filter((r) => r.startedAt && new Date(r.startedAt) > since && ["completed", "partial"].includes(r.status));
    if (after.length >= 2) return;
    await runNow(page);
  }
  throw new Error("two runs never finished");
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(420_000);
  users.fine = await funded(browser);
  users.short = await funded(browser);
  users.other = await funded(browser);
  users.surplus = await funded(browser);
  // One more block on the chain, so every deposit above is past the confirmations a run reads at.
  const chain = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  expect((await chain.request.post("/api/v1/_test/chain/emit", { data: { to: `0x${"e2".repeat(20)}`, amount: "1" } })).ok()).toBe(true);

  ops = await freshAdmin(browser, "operations", "Ope Ledger");
  // The ledger holds the deposits once the worker has credited them.
  for (const u of Object.values(users)) {
    await expect.poll(async () => (await userView(ops, u)).balance.available, { timeout: 60_000 }).toBe(FIFTY);
  }
  const base = async (u: string) => (await userView(ops, u)).walletAddresses.find((w) => w.chain === "base")?.address ?? "";
  for (const [u, amount] of [[users.short, "20000000"], [users.other, "45000000"], [users.surplus, "60000000"]] as const) {
    const set = await chain.request.post("/api/v1/_test/chain/balance", { data: { chain: "base", address: await base(u), asset: "USDC", amount } });
    expect(set.ok()).toBe(true);
  }
  await chain.close();

  await runTwiceAfter(ops, new Date());
  const [s] = await openCasesOf(ops, users.short);
  const [o] = await openCasesOf(ops, users.other);
  cases.short = s?.serial ?? "";
  cases.other = o?.serial ?? "";
  cases.surplus = (await openCasesOf(ops, users.surplus))[0]?.serial ?? "";
});

/** An Owner approves the adjustment from its page. */
async function approveAs(owner: Page, serial: string): Promise<void> {
  await owner.goto(`/admin/ledger?adj=${serial}`);
  const adj = owner.getByRole("dialog", { name: `Adjustment ${serial}` });
  await adj.getByRole("button", { name: "Approve" }).click();
  await confirmWith(adj.getByRole("group", { name: `Approve ${serial}?` }), "Matches the chain reading", "Approve");
  await expect(owner.getByRole("status")).toHaveText("Approved and posted");
}

/** Proposes from the case drawer's open confirm: the new serial. */
async function proposeIn(page: Page, confirm: ReturnType<Page["getByRole"]>, reason: string, button: string): Promise<string> {
  await confirmWith(confirm, reason, button);
  const toast = page.getByRole("status");
  await expect(toast).toHaveText(/^Adjustment ADJ-\d+ proposed$/);
  return /ADJ-\d+/.exec((await toast.textContent()) ?? "")?.[0] ?? "";
}

test.afterAll(async () => {
  await ops?.context().close();
});

test("funded wallets on the fake chain open no case", async () => {
  expect(await openCasesOf(ops, users.fine)).toEqual([]);
  const sql = postgres(E2E_DB_URL, { max: 1, onnotice: () => {} });
  try {
    const rows = await sql`select 1 from recon_cases rc join users u on u.id = rc.user_id where u.username = ${users.fine}`;
    expect(rows).toHaveLength(0);
  } finally {
    await sql.end();
  }
  await ops.goto(`/admin/users/${users.fine}`);
  await expect(ops.getByTestId("user-balance")).toContainText("50");
  await expect(ops.getByRole("heading", { name: "Open discrepancies" })).toHaveCount(0);
});

test("an escalation by support shows on the case history", async ({ browser }) => {
  expect(cases.other).toMatch(/^D-/);
  const support = await freshAdmin(browser, "support", "Sade Escalates");
  await support.goto(`/admin/recon?case=${cases.other}`);
  const drawer = support.getByRole("dialog", { name: `${cases.other}, Wallet shortfall` });
  await expect(drawer.getByText(`@${users.other}`)).toBeVisible();
  // Support may escalate, never propose or resolve.
  await expect(drawer.getByRole("button", { name: "Propose adjustment" })).toHaveCount(0);
  await expect(drawer.getByRole("button", { name: "Resolve with note" })).toHaveCount(0);
  await drawer.getByRole("button", { name: "Escalate" }).click();
  const confirm = drawer.getByRole("group", { name: `Escalate ${cases.other}?` });
  await confirmWith(confirm, "Shortfall on a funded wallet, needs Operations", "Escalate");
  await expect(support.getByRole("status")).toHaveText("Escalated");

  const history = drawer.getByRole("list", { name: "History" });
  await expect(history).toContainText("Escalated");
  await expect(history).toContainText("By Sade Escalates. Shortfall on a funded wallet, needs Operations");
  await expect(drawer.getByRole("button", { name: "Escalate" })).toHaveCount(0);
  await support.context().close();
});

test("the maker sees no approve button on their own proposal", async () => {
  expect(cases.other).toMatch(/^D-/);
  await ops.goto(`/admin/recon?case=${cases.other}`);
  const drawer = ops.getByRole("dialog", { name: `${cases.other}, Wallet shortfall` });
  await drawer.getByRole("button", { name: "Propose adjustment" }).click();
  const confirm = drawer.getByRole("group", { name: `Propose an adjustment for ${cases.other}` });
  await confirm.getByLabel("Template").selectOption({ label: "Settle covers the shortfall" });
  await expect(confirm.getByRole("cell", { name: "settle:losses" })).toBeVisible();
  await confirmWith(confirm, "Settle covers it while the wallet is checked", "Propose adjustment");
  await expect(ops.getByRole("status")).toHaveText(/^Adjustment ADJ-\d+ proposed$/);

  // While it waits, the case takes no other proposal and is not resolved, and says why.
  await expect(drawer.getByRole("note").filter({ hasText: "is waiting for approval. Approve, reject or cancel it before proposing another adjustment or resolving the case." })).toBeVisible();
  await expect(drawer.getByRole("button", { name: "Propose adjustment" })).toHaveCount(0);
  await expect(drawer.getByRole("button", { name: "Resolve with note" })).toHaveCount(0);

  // Its page: the maker is told another admin approves it, and has Cancel but no Approve.
  await drawer.getByRole("note").getByRole("link", { name: /^ADJ-/ }).click();
  const adj = ops.getByRole("dialog", { name: /^Adjustment ADJ-/ });
  await expect(adj.getByText("You proposed this. Another admin approves it.")).toBeVisible();
  await expect(adj.getByRole("button", { name: "Approve" })).toHaveCount(0);
  await expect(adj.getByRole("button", { name: "Reject" })).toHaveCount(0);
  // The maker takes it back, so the case is free for another proposal.
  await adj.getByRole("button", { name: "Cancel proposal" }).click();
  const cancel = adj.getByRole("group", { name: /^Cancel your proposal ADJ-/ });
  await confirmWith(cancel, "Proposed only to check the approval rule", "Cancel proposal");
  await expect(ops.getByRole("status")).toHaveText("Proposal cancelled");
});

test("a shortfall seen twice shows as a critical case; ops proposes debit_user; a second admin approves; the case resolves and the user's balance drops", async ({ browser }) => {
  test.setTimeout(120_000);
  expect(cases.short).toMatch(/^D-/);
  await ops.goto("/admin/recon");
  await ops.getByRole("group", { name: "Severity" }).getByRole("button", { name: /^Critical/ }).click();
  const row = ops.getByRole("row").filter({ hasText: cases.short });
  await expect(row).toContainText("Critical");
  await expect(row).toContainText("Wallet shortfall");
  await expect(row).toContainText(`@${users.short}`);
  await expect(row).toContainText("$30.00");
  await row.getByRole("link", { name: cases.short }).click();

  const drawer = ops.getByRole("dialog", { name: `${cases.short}, Wallet shortfall` });
  await expect(drawer).toContainText("$50.00");
  await expect(drawer).toContainText("$20.00");
  await drawer.getByRole("button", { name: "Propose adjustment" }).click();
  const confirm = drawer.getByRole("group", { name: `Propose an adjustment for ${cases.short}` });
  // Debit user comes first for a shortfall, with the case amount filled in and both legs shown.
  await expect(confirm.getByLabel("Template")).toHaveValue("debit_user");
  await expect(confirm.getByLabel("Amount")).toHaveValue("30.00");
  await expect(confirm.getByRole("cell", { name: `user:@${users.short}:available` })).toBeVisible();
  await expect(confirm.getByRole("cell", { name: /^holder:/ })).toBeVisible();
  await expect(confirm).toContainText("A different admin approves it.");
  await confirmWith(confirm, "Duplicate credit, the chain never held it", "Propose adjustment");
  const proposed = ops.getByRole("status");
  await expect(proposed).toHaveText(/^Adjustment ADJ-\d+ proposed$/);
  const serial = /ADJ-\d+/.exec((await proposed.textContent()) ?? "")?.[0] ?? "";

  // A second admin, an Owner, approves it from the waiting list.
  const owner = await freshAdmin(browser, "owner", "Olu Approves");
  await owner.goto("/admin/ledger");
  const waiting = owner.getByRole("table", { name: "Adjustments waiting for approval" });
  const line = waiting.getByRole("row").filter({ hasText: serial });
  await expect(line).toContainText("Ope Ledger");
  await expect(line).toContainText("Debit user");
  await expect(line).toContainText(`user:@${users.short}:available`);
  await line.getByRole("link", { name: serial }).click();
  const adj = owner.getByRole("dialog", { name: `Adjustment ${serial}` });
  await adj.getByRole("button", { name: "Approve" }).click();
  const approve = adj.getByRole("group", { name: `Approve ${serial}?` });
  await confirmWith(approve, "Matches the chain reading", "Approve");
  await expect(owner.getByRole("status")).toHaveText("Approved and posted");

  // The case resolved with it, and the user's balance dropped by the amount.
  await owner.goto(`/admin/recon?case=${cases.short}`);
  const done = owner.getByRole("dialog", { name: `${cases.short}, Wallet shortfall` });
  await expect(done.locator(".chip").first()).toHaveText("Resolved");
  await expect(done.getByRole("list", { name: "History" })).toContainText(`${serial}, approved by Olu Approves`);
  await owner.goto(`/admin/users/${users.short}`);
  await expect(owner.getByTestId("user-balance")).toHaveText("$20.00");
  expect((await userView(owner, users.short)).balance.available).toBe("20000000");
  await owner.context().close();
});

test("a surplus is held in suspense with the case left open, then moved to the user, which resolves it", async ({ browser }) => {
  test.setTimeout(120_000);
  expect(cases.surplus).toMatch(/^D-/);
  const owner = await freshAdmin(browser, "owner", "Olu Surplus");
  const name = `${cases.surplus}, Wallet surplus`;

  // Hold the surplus: once approved, the money sits in suspense and the case stays open.
  await ops.goto(`/admin/recon?case=${cases.surplus}`);
  let drawer = ops.getByRole("dialog", { name });
  await expect(drawer.getByRole("button", { name: "Move to user" })).toHaveCount(0);
  await drawer.getByRole("button", { name: "Propose adjustment" }).click();
  const hold = drawer.getByRole("group", { name: `Propose an adjustment for ${cases.surplus}` });
  await hold.getByLabel("Template").selectOption({ label: "Hold the surplus" });
  await expect(hold.getByLabel("Amount")).toHaveValue("10.00");
  await expect(hold.getByRole("cell", { name: "settle:suspense" })).toBeVisible();
  const held = await proposeIn(ops, hold, "Nobody has claimed it yet, holding it", "Propose adjustment");
  await approveAs(owner, held);

  await ops.goto(`/admin/recon?case=${cases.surplus}`);
  drawer = ops.getByRole("dialog", { name });
  await expect(drawer.getByText("Resolved", { exact: true })).toHaveCount(0);
  await expect(drawer.getByText("In suspense for this case", { exact: true })).toBeVisible();
  await expect(drawer.getByRole("list", { name: "History" })).toContainText(`${held}, approved by Olu Surplus`);

  // While money is held: no resolving with a note, and no second surplus; the note says the way out.
  await expect(drawer.getByRole("note").filter({ hasText: `${cases.surplus} still holds $10.00 in suspense for this case. Move it to the user, or reverse ${held}, before resolving.` })).toBeVisible();
  await expect(drawer.getByRole("button", { name: "Resolve with note" })).toHaveCount(0);
  await drawer.getByRole("button", { name: "Propose adjustment" }).click();
  const second = drawer.getByRole("group", { name: `Propose an adjustment for ${cases.surplus}` });
  await expect(second.getByLabel("Template")).toHaveValue("credit_user");
  await expect(second.getByRole("option", { name: "Hold the surplus" })).toHaveCount(0);
  await second.getByRole("button", { name: "Cancel" }).click();

  // Move to user: capped at what the case holds in suspense. A part first: the case stays open with the rest.
  await drawer.getByRole("button", { name: "Move to user" }).click();
  let move = drawer.getByRole("group", { name: `Move money to @${users.surplus}?` });
  await expect(move.getByLabel("Amount")).toHaveValue("10.00");
  await move.getByLabel("Amount").fill("10.01");
  await expect(move).toContainText("Only $10.00 is in suspense for this case.");
  await move.getByLabel("Amount").fill("4");
  await expect(move.getByRole("cell", { name: `user:@${users.surplus}:available` })).toBeVisible();
  const part = await proposeIn(ops, move, "She sent part of it, see the ticket", "Propose move");
  await approveAs(owner, part);
  await ops.goto(`/admin/recon?case=${cases.surplus}`);
  drawer = ops.getByRole("dialog", { name });
  await expect(drawer.getByText("Resolved", { exact: true })).toHaveCount(0);
  // After a partial move the surplus can no longer be reversed: the note no longer suggests it, and its drawer says why.
  await expect(drawer.getByRole("note").filter({ hasText: `${cases.surplus} still holds $6.00 in suspense for this case. Move it to the user before resolving.` })).toBeVisible();
  await ops.goto(`/admin/ledger?adj=${held}`);
  const parked = ops.getByRole("dialog", { name: `Adjustment ${held}` });
  await expect(parked.getByRole("note").filter({ hasText: `${cases.surplus} holds only $6.00 there` })).toBeVisible();
  await expect(parked.getByRole("button", { name: "Reverse" })).toHaveCount(0);
  await ops.goto(`/admin/recon?case=${cases.surplus}`);
  drawer = ops.getByRole("dialog", { name });

  // The rest: the move that empties it resolves the case.
  await drawer.getByRole("button", { name: "Move to user" }).click();
  move = drawer.getByRole("group", { name: `Move money to @${users.surplus}?` });
  await expect(move.getByLabel("Amount")).toHaveValue("6.00");
  const moved = await proposeIn(ops, move, "She sent the rest of it too, see the ticket", "Propose move");
  await approveAs(owner, moved);

  // Approving the move resolves the case, and the user has the money.
  await owner.goto(`/admin/recon?case=${cases.surplus}`);
  const done = owner.getByRole("dialog", { name });
  await expect(done.locator(".chip").first()).toHaveText("Resolved");
  expect((await userView(owner, users.surplus)).balance.available).toBe("60000000");
  await owner.context().close();
});
