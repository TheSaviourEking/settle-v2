import type { AdminPage, AuditRowView, ConfigKind } from "@settle/contracts";
import type { Page } from "@playwright/test";
import { ADMIN_URL, expect, test } from "../helpers";
import { adminWrite, freshAdmin, readConfig } from "./fresh";

test.use({ baseURL: ADMIN_URL });

// Fees, limits and flags are shared by every test and every run (the e2e database is never truncated). This file runs
// in the "flags" project, after every other test and one at a time, and each test puts back what it changed.

/** Cancels a pending scheduled change of `kind`, if there is one (a failed earlier run may have left it). */
async function noPending(page: Page, kind: ConfigKind): Promise<void> {
  if ((await readConfig(page)).kinds[kind].scheduled) {
    expect((await adminWrite(page, `/config/${kind}/cancel-scheduled`, { reason: "e2e clean up" })).ok()).toBe(true);
  }
}

async function kill(page: Page, key: "payoutsPaused" | "sendsPaused", on: boolean): Promise<void> {
  expect((await adminWrite(page, `/flags/${key}/kill`, { on, reason: "e2e clean up" })).ok()).toBe(true);
}

/** Tomorrow in WAT, as the date input wants it. */
const tomorrowWat = (): string => new Date(Date.now() + 3_600_000 + 86_400_000).toISOString().slice(0, 10);

test("operations schedules a cash-out fee change, cannot schedule a second, cancels it, and the audit shows the schedule and the cancel", async ({ page }) => {
  test.setTimeout(90_000);
  const { me } = await freshAdmin(page, "operations", "Ope Fees");
  await noPending(page, "fee_schedule");
  const before = (await readConfig(page)).kinds.fee_schedule;
  const next = before.value.cashoutFeeBps >= 400 ? before.value.cashoutFeeBps - 10 : before.value.cashoutFeeBps + 10;
  const nextText = `${Math.floor(next / 100)}.${String(next % 100).padStart(2, "0")}`;
  try {
    await page.goto("/admin/fees");
    await expect(page.getByRole("heading", { name: "Fees and limits" })).toBeVisible();
    await expect(page.getByRole("row", { name: /Reconciliation settings/ })).toBeVisible();
    await page.getByRole("row", { name: /^Cash-out fee/ }).click();
    await page.getByRole("button", { name: "Schedule a change" }).click();
    await page.getByLabel("New value").fill(nextText);
    await page.getByRole("button", { name: "At a date and time" }).click();
    await page.getByLabel("Date").fill(tomorrowWat());
    await page.getByLabel("Time").fill("18:00");
    await page.getByLabel("Reason, required").fill("Payout cost review after the price change");
    await expect(page.locator("#impact")).toContainText("Applies to quotes created after 18:00 WAT on");
    await page.getByRole("button", { name: "Review change" }).click();

    const review = page.getByRole("group", { name: "Review change" });
    await expect(review).toContainText(`After, v${before.version + 1}`);
    await expect(review).toContainText(`${nextText}%`);
    const go = review.getByRole("button", { name: "Schedule change" });
    await expect(go).toBeDisabled();
    await review.getByPlaceholder("CONFIRM").fill("CONFIRM");
    await go.click();
    await expect(page.locator(".done-line")).toContainText(`Cash-out fee changes to ${nextText}%`);

    // A second change to fees is refused while the first is scheduled: the page says so, and the API writes nothing.
    const scheduled = page.getByRole("table", { name: "Scheduled changes" });
    await expect(scheduled.getByRole("row", { name: /Cash-out fee/ })).toBeVisible();
    await page.getByRole("button", { name: "Done" }).click();
    await expect(page.getByText(/A change to fees is already scheduled for .* WAT\. Cancel it under Scheduled changes before making another\./)).toBeVisible();
    await expect(page.getByRole("button", { name: "Schedule a change" })).toHaveCount(0);
    const now = await readConfig(page);
    const second = await adminWrite(page, "/config/fee_schedule", { value: { cashoutFeeBps: next }, baseVersion: now.kinds.fee_schedule.version, effectiveFrom: "now", reason: "Second change", confirm: "CONFIRM" });
    expect(second.status()).toBe(409);
    expect(((await second.json()) as { error: { code: string } }).error.code).toBe("CONFIG_SCHEDULE_PENDING");

    // Cancel it.
    await scheduled.getByRole("button", { name: "Cancel" }).click();
    const cancel = page.getByRole("group", { name: "Cancel the scheduled change to Cash-out fee?" });
    await cancel.getByLabel("Reason, saved to the audit log").fill("Rise postponed to next month");
    await cancel.getByRole("button", { name: "Cancel scheduled change" }).click();
    await expect(scheduled).toContainText("No scheduled changes");
    expect((await readConfig(page)).kinds.fee_schedule).toMatchObject({ value: before.value, scheduled: null });
  } finally {
    await noPending(page, "fee_schedule");
  }

  // The audit log: exactly the schedule and the cancel, by this admin.
  const audit = (await (await page.request.get(`/api/admin/v1/audit?by=${me.id}&category=FEE`)).json()) as AdminPage<AuditRowView>;
  expect(audit.items.map((r) => r.action)).toEqual(["config:fee_schedule:cancel-scheduled", "config:fee_schedule"]);
  await page.goto("/admin/audit");
  await page.getByLabel("Who").selectOption({ label: "Ope Fees" });
  await page.getByRole("button", { name: "Fees and limits" }).click();
  await expect(page.locator("#acount")).toHaveText("2 entries");
  await page.getByRole("row", { name: /config:fee_schedule:cancel-scheduled/ }).click();
  await expect(page.getByText("Rise postponed to next month").first()).toBeVisible();
  await expect(page.getByText("Ope Fees, Operations, signed in with a passkey")).toBeVisible();
});

test("pausing payouts needs a reason but no typing and shows the console banner", async ({ page }) => {
  test.setTimeout(60_000);
  await freshAdmin(page, "operations", "Ope Payouts");
  await kill(page, "payoutsPaused", false);
  try {
    await page.goto("/admin/flags/payoutsPaused");
    await expect(page.getByRole("heading", { name: "Kill switch" })).toBeVisible();
    await page.getByRole("button", { name: "Pause payouts now" }).click();
    const confirm = page.getByRole("group", { name: "Pause payouts for everyone?" });
    await expect(confirm.getByPlaceholder("CONFIRM")).toHaveCount(0);
    await confirm.getByRole("button", { name: "Pause payouts now" }).click();
    await expect(confirm.getByRole("alert")).toHaveText("Add a reason. Every change in the console says why.");
    await confirm.getByLabel("Reason, saved to the audit log").fill("Provider payouts returning errors, INC-91");
    await confirm.getByRole("button", { name: "Pause payouts now" }).click();
    await expect(page.locator(".done-line")).toContainText("Payouts are paused for everyone.");
    const banner = page.locator(".kill-banner");
    await expect(banner).toContainText("Payouts are paused for everyone.");
    await page.goto("/admin");
    await expect(banner).toContainText("Payouts are paused for everyone.");
    expect((await readConfig(page)).kinds.feature_flags.value.payoutsPaused).toBe(true);
  } finally {
    await kill(page, "payoutsPaused", false);
  }
  await page.reload();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await expect(page.locator(".kill-banner")).not.toContainText("Payouts");
});

test("pausing sends while a flag change is scheduled works and says the scheduled change was cancelled", async ({ page }) => {
  test.setTimeout(60_000);
  await freshAdmin(page, "operations", "Ope Sends");
  await kill(page, "sendsPaused", false);
  await noPending(page, "feature_flags");
  try {
    const flags = (await readConfig(page)).kinds.feature_flags;
    const at = new Date(Date.now() + 86_400_000).toISOString();
    const set = await adminWrite(page, "/config/feature_flags", { value: { ...flags.value, tier3Enabled: !flags.value.tier3Enabled }, baseVersion: flags.version, effectiveFrom: at, reason: "Tier three launch", confirm: "CONFIRM" });
    expect(set.ok()).toBe(true);

    await page.goto("/admin/flags");
    await expect(page.getByText("A flag change is scheduled")).toBeVisible();
    await page.getByRole("link", { name: "sendsPaused" }).click();
    await page.getByRole("button", { name: "Pause sends now" }).click();
    const confirm = page.getByRole("group", { name: "Pause sends for everyone?" });
    await expect(confirm).toContainText("Pausing cancels it.");
    await confirm.getByLabel("Reason, saved to the audit log").fill("Chain incident, INC-92");
    await confirm.getByRole("button", { name: "Pause sends now" }).click();
    const done = page.locator(".done-line");
    await expect(done).toContainText("Sends are paused for everyone.");
    await expect(done).toContainText("A scheduled flag change was cancelled; set it again.");
    const after = (await readConfig(page)).kinds.feature_flags;
    expect(after).toMatchObject({ scheduled: null, value: { ...flags.value, sendsPaused: true } });
  } finally {
    await kill(page, "sendsPaused", false);
    await noPending(page, "feature_flags");
  }
});

test("operations sees the approval thresholds read-only; an owner changes one", async ({ page, browser }) => {
  test.setTimeout(90_000);
  await freshAdmin(page, "operations", "Ope Thresholds");
  await page.goto("/admin/fees");
  for (const label of ["Owner approval above", "Largest adjustment"]) {
    await expect(page.getByRole("row", { name: new RegExp(`^${label}`) })).toContainText("Only an Owner changes approval thresholds.");
  }
  await page.getByRole("row", { name: /^Owner approval above/ }).click();
  await expect(page.getByRole("heading", { name: "Owner approval above", level: 2 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Schedule a change" })).toHaveCount(0);
  // Operations still changes the other reconciliation settings.
  await page.getByRole("row", { name: /^Report as stuck after/ }).click();
  await expect(page.getByRole("button", { name: "Schedule a change" })).toBeVisible();

  const ctx = await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": `10.252.${Math.floor(Math.random() * 250)}.3` } });
  const owner = await ctx.newPage();
  await freshAdmin(owner, "owner", "Olu Thresholds");
  await noPending(owner, "risk_settings");
  const risk = (await readConfig(owner)).kinds.risk_settings;
  const next = risk.value.adjustmentOwnerAboveUsd === "150.00" ? "100.00" : "150.00";
  await owner.goto("/admin/fees");
  await owner.getByRole("row", { name: /^Owner approval above/ }).click();
  await owner.getByRole("button", { name: "Schedule a change" }).click();
  await owner.getByLabel("New value").fill(next);
  await owner.getByLabel("Reason, required").fill("Approval threshold review, OPS-240");
  await expect(owner.locator("#impact")).toContainText(`Adjustments of $${next} or more need an Owner to approve.`);
  await owner.getByRole("button", { name: "Review change" }).click();
  const review = owner.getByRole("group", { name: "Review change" });
  await review.getByPlaceholder("CONFIRM").fill("CONFIRM");
  await review.getByRole("button", { name: "Apply change" }).click();
  await expect(owner.locator(".done-line")).toContainText(`Owner approval above is now $${next}.`);
  await expect(owner.getByRole("row", { name: /^Owner approval above/ })).toContainText(`$${next}`);
  expect((await readConfig(owner)).kinds.risk_settings.value.adjustmentOwnerAboveUsd).toBe(next);
  await ctx.close();
});

test("support sees fees read-only with the design's no-permission note", async ({ page }) => {
  await freshAdmin(page, "support", "Sade Fees");
  await page.goto("/admin/fees");
  await expect(page.getByText("You don’t have permission to change fees")).toBeVisible();
  await expect(page.getByText("Fees and limits need Owner or Operations. You’re viewing as Support.")).toBeVisible();
  await expect(page.getByRole("row", { name: /^Cash-out fee/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Change" })).toHaveCount(0);
  await page.getByRole("row", { name: /^Minimum send/ }).click();
  await expect(page.getByRole("heading", { name: "Minimum send", level: 2 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Schedule a change" })).toHaveCount(0);
  await page.goto("/admin/flags/payoutsPaused");
  await expect(page.getByText("Kill switches need Owner or Operations.")).toBeVisible();
});
