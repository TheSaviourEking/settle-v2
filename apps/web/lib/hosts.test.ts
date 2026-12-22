import { validateUsername } from "@settle/domain";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config, middleware } from "../middleware";
import { isAppPath, needsSession, otherOrigin, readOrigins } from "./hosts";

const SITE = "https://settleme.cash";
const APP = "https://app.settleme.cash";
const both = readOrigins({ WEB_ORIGIN: `${APP}/`, SITE_ORIGIN: SITE });

describe("origins", () => {
  it("splits only when both are set and differ", () => {
    expect(both).toEqual({ site: SITE, app: APP });
    for (const env of [{}, { WEB_ORIGIN: APP }, { SITE_ORIGIN: SITE }, { WEB_ORIGIN: SITE, SITE_ORIGIN: SITE }, { WEB_ORIGIN: "nonsense", SITE_ORIGIN: SITE }]) expect(readOrigins(env)).toEqual({ site: "", app: "" });
  });
  it("takes only http and https addresses", () => {
    for (const bad of ["settleme.cash:443", "localhost:3000", "ftp://settleme.cash"]) {
      expect(readOrigins({ WEB_ORIGIN: APP, SITE_ORIGIN: bad }), bad).toEqual({ site: "", app: "" });
      expect(readOrigins({ WEB_ORIGIN: bad, SITE_ORIGIN: SITE }), bad).toEqual({ site: "", app: "" });
    }
    expect(readOrigins({ WEB_ORIGIN: "http://app.localhost:3000", SITE_ORIGIN: "http://site.localhost:3000" })).toEqual({ site: "http://site.localhost:3000", app: "http://app.localhost:3000" });
  });
  it("sends each page to its own address", () => {
    for (const p of ["/signin", "/signup/bank", "/home", "/settings/limits", "/cash-out", "/not-me", "/recover", "/requests/new"]) {
      expect(otherOrigin(both, "settleme.cash", p), p).toBe(APP);
      expect(otherOrigin(both, "app.settleme.cash", p), p).toBeUndefined();
    }
    for (const p of ["/pricing", "/check", "/ada", "/ada/k3f9", "/r/STL-4Q7K-2291", "/homely", "/signins"]) {
      expect(otherOrigin(both, "settleme.cash", p), p).toBeUndefined();
      expect(otherOrigin(both, "app.settleme.cash", p), p).toBe(SITE);
    }
    expect(otherOrigin(both, "app.settleme.cash", "/admin")).toBeUndefined();
    expect(otherOrigin(both, "admin.settleme.cash", "/ada")).toBeUndefined();
    expect(otherOrigin({ site: "", app: "" }, "localhost:3000", "/home")).toBeUndefined();
  });
  it("no app address can be somebody's payment link", () => {
    for (const p of ["home", "activity", "cash-out", "requests", "send", "settings", "links", "signin", "signup", "recover", "not-me"]) {
      expect(isAppPath(`/${p}`), p).toBe(true);
      expect(validateUsername(p).ok, p).toBe(false);
    }
    expect(needsSession("/signin")).toBe(false);
  });
});

describe("the Share page", () => {
  it("share is an app path that needs a session", () => {
    for (const p of ["/share", "/statements", "/statements/2026-10"]) {
      expect(isAppPath(p), p).toBe(true);
      expect(needsSession(p), p).toBe(true);
      expect(otherOrigin(both, "settleme.cash", p), p).toBe(APP);
      expect(validateUsername(p.split("/")[1] ?? "").ok, p).toBe(false);
    }
  });
  it("its pictures answer on both addresses, so Save downloads from the app's own", () => {
    for (const host of ["settleme.cash", "app.settleme.cash"]) expect(otherOrigin(both, host, "/og/share/ada/square"), host).toBeUndefined();
  });
});

describe("middleware on two addresses", () => {
  beforeEach(() => {
    vi.stubEnv("WEB_ORIGIN", APP);
    vi.stubEnv("SITE_ORIGIN", SITE);
  });
  afterEach(() => vi.unstubAllEnvs());
  const go = (url: string, cookie?: string) => {
    const u = new URL(url);
    const res = middleware(new NextRequest(url, { headers: { host: u.host, ...(cookie ? { cookie } : {}) } }));
    return res.headers.get("location");
  };
  it("redirects to the right address, keeping the path and query", () => {
    expect(go(`${SITE}/not-me?t=abc`)).toBe(`${APP}/not-me?t=abc`);
    expect(go(`${APP}/ada?amount=400&note=Logo%20design`)).toBe(`${SITE}/ada?amount=400&note=Logo%20design`);
    expect(go(`${SITE}/ada`)).toBeNull();
  });
  it("can't be made to redirect anywhere else", () => {
    for (const p of ["//evil.example/x", "/\\evil.example", "/@evil.example"]) expect(new URL(go(`${APP}${p}`) ?? SITE).origin, p).toBe(SITE);
  });
  it("remembers the statement a signed-out person asked for, and nothing else", () => {
    expect(go(`${APP}/statements/2026-11`)).toBe(`${APP}/signin?next=/statements/2026-11`);
    expect(go(`${SITE}/statements/2026-11`)).toBe(`${APP}/statements/2026-11`);
    expect(go(`${APP}/statements/2026-11`, "settle_session=x")).toBeNull();
    for (const p of ["/statements/2026-11?next=//evil.example", "/settings?next=/statements/2026-11", "/statements/2026-13", "/statements/%2e%2e/settings", "/statements/2026-11%2F..", "/statements//evil.example"]) {
      expect([`${APP}/signin`, `${APP}/signin?next=/statements/2026-11`], p).toContain(go(`${APP}${p}`));
    }
    expect(go(`${APP}/settings?next=/statements/2026-11`)).toBe(`${APP}/signin`);
  });
  it("opens the app on Home when signed in and on sign-in when not", () => {
    expect(go(`${APP}/`, "settle_session=x")).toBe(`${APP}/home`);
    expect(go(`${APP}/`)).toBe(`${APP}/signin`);
    expect(go(`${APP}/cash-out`)).toBe(`${APP}/signin`);
    expect(go(`${APP}/home`, "settle_session=x")).toBeNull();
    expect(go(`${SITE}/`)).toBeNull();
  });
});

describe("preview images and Marks", () => {
  it("belong to the site, so the app's address sends them there", () => {
    for (const p of ["/og/u/ada", "/og/r/STL-4Q7K-2291", "/m/ada.png"]) {
      expect(otherOrigin(both, "app.settleme.cash", p), p).toBe(SITE);
      expect(otherOrigin(both, "settleme.cash", p), p).toBeUndefined();
      // The matcher skips paths with a dot, so /m/ is named on its own.
      expect(unstable_doesMiddlewareMatch({ config, url: p }), p).toBe(true);
    }
    expect(unstable_doesMiddlewareMatch({ config, url: "/favicon.ico" })).toBe(false);
  });
});
