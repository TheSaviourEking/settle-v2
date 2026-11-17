import { expect, newContact, nextIp, test } from "./helpers";

// The Next rewrite passes x-forwarded-for through as sent and the API (TRUST_PROXY=true) reads its
// right-most entry, so the real per-IP code limit (10 an hour) is what each test's own address meets.
test("the per-IP limit is real and keyed on the forwarded address", async ({ playwright }) => {
  const ctx = async (ip: string) =>
    playwright.request.newContext({ baseURL: "http://localhost:3000", extraHTTPHeaders: { "x-forwarded-for": ip } });
  const a = await ctx(nextIp());
  const b = await ctx(nextIp());
  const statuses: number[] = [];
  for (let i = 0; i < 11; i++) statuses.push((await a.post("/api/v1/auth/code", { data: { contact: newContact() } })).status());
  expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
  expect(statuses[10]).toBe(429);
  // Another address is untouched.
  expect((await b.post("/api/v1/auth/code", { data: { contact: newContact() } })).status()).toBe(200);
  await a.dispose();
  await b.dispose();
});
