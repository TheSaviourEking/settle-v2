import { expect, type APIRequestContext } from "@playwright/test";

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
    const res = await request.get(`/api/v1/_test/last-code?contact=${encodeURIComponent(contact)}`);
    expect(res.ok()).toBe(true);
    code = ((await res.json()) as { code: string }).code;
    expect(code).not.toBe(not);
  }).toPass({ timeout: 5_000 });
  return code;
}

/** Creates an account straight through the API (no browser), for tests that start from "already signed up". */
export async function createUser(request: APIRequestContext, contact: string, username: string): Promise<string> {
  expect((await request.post("/api/v1/auth/code", { data: { contact } })).ok()).toBe(true);
  const code = await lastCode(request, contact);
  const verified = await request.post("/api/v1/auth/verify", { data: { contact, code } });
  expect(verified.ok()).toBe(true);
  const { ticket } = (await verified.json()) as { ticket: string };
  const res = await request.post("/api/v1/signup", {
    data: { ticket, username, bankCode: BANK.code, accountNumber: BANK.account },
  });
  expect(res.ok()).toBe(true);
  return code; // the code already used, so a later sign-in can wait for a fresh one
}
