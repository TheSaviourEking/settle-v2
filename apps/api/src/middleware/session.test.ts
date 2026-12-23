import { Hono } from "hono";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { deviceOf, setDeviceCookie } from "./session.js";

const random = { bytes: (n: number) => new Uint8Array(randomBytes(n)), digits: () => "0" };
const held = (c: string) => c.repeat(43);

/** What a sign-in does with the device cookie, on an app served at `webOrigin`. */
async function signIn(webOrigin: string, cookie?: string): Promise<{ device: string; set: string }> {
  const app = new Hono().get("/", (c) => {
    const device = deviceOf(c, random, webOrigin);
    setDeviceCookie(c, device, webOrigin);
    return c.text(device);
  });
  const res = await app.request("/", cookie === undefined ? {} : { headers: { cookie } });
  return { device: await res.text(), set: res.headers.get("set-cookie") ?? "" };
}

describe("the device cookie's name", () => {
  it("is __Host- on https, and only that one is read", async () => {
    const https = "https://app.example.test";
    const fresh = await signIn(https);
    expect(fresh.set).toBe(`__Host-settle_device=${fresh.device}; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Lax`);
    expect((await signIn(https, `__Host-settle_device=${held("a")}`)).device).toBe(held("a"));
    // A plain cookie is one another host on the domain could have set.
    expect((await signIn(https, `settle_device=${held("b")}`)).device).not.toBe(held("b"));
  });

  it("is plain on http localhost, and only that one is read", async () => {
    const http = "http://localhost:3000";
    expect((await signIn(http)).set).toMatch(/^settle_device=/);
    expect((await signIn(http, `settle_device=${held("a")}`)).device).toBe(held("a"));
    expect((await signIn(http, `__Host-settle_device=${held("b")}`)).device).not.toBe(held("b"));
  });
});
