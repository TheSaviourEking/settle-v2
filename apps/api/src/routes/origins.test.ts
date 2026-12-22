import { describe, expect, it } from "vitest";
import { freshIp, giveWallet, ORIGIN, signUpUser, useApi } from "../testing/harness.js";

const SITE = "https://site.example.test";
const APP = ORIGIN; // the harness signs people up from here
const api = useApi({ SITE_ORIGIN: SITE });

/** A browser's POST from a page on `origin`. */
const post = (path: string, origin: string, body: unknown, token?: string) =>
  api.composed.app.request(path, {
    method: "POST",
    headers: { origin, "content-type": "application/json", "x-forwarded-for": freshIp(), ...(token ? { cookie: `settle_session=${token}` } : {}) },
    body: JSON.stringify(body),
  });

describe("the site and the app on their own addresses", () => {
  it("a payment starts only from the public site", async () => {
    const ada = await signUpUser(api, "ada");
    await giveWallet(api, ada.userId);
    const pay = (origin: string) => post("/v1/public/ada/intents", origin, { payerName: "Chidi", amount: "10000000" });
    expect((await pay(SITE)).status).toBe(200);
    expect((await pay("https://evil.example")).status).toBe(403);
    expect((await pay(APP)).status).toBe(403);
  });

  it("a page on the public site can't act for a signed-in person, even with their cookie, nor start a sign-in", async () => {
    const ada = await signUpUser(api, "ada");
    const link = (origin: string) => post("/v1/links", origin, { amount: "25000000" }, ada.token);
    expect((await link(APP)).status).toBe(200);
    expect((await link(SITE)).status).toBe(403);
    expect((await post("/v1/auth/code", SITE, { contact: "x@example.com" })).status).toBe(403);
    expect((await post("/v1/auth/code", APP, { contact: "x@example.com" })).status).toBe(200);
  });

  it("the session cookie names no domain, so the browser keeps it on the app's address alone", async () => {
    const set = await signInCookie();
    expect(set).toMatch(/settle_session=/);
    expect(set).not.toMatch(/domain=/i);
  });
});

async function signInCookie(): Promise<string> {
  const { setSessionCookie } = await import("../middleware/session.js");
  const { Hono } = await import("hono");
  const app = new Hono().get("/", (c) => (setSessionCookie(c, "t"), c.text("")));
  return (await app.request("/")).headers.get("set-cookie") ?? "";
}
