import { describe, expect, it } from "vitest";
import { hostOf, linkOrigin, linkText, linkUrl } from "./config";

const headers = (h: Record<string, string>) => new Headers(h);
const SITE = "https://v2-staging.settleme.cash";

describe("payment links are on this environment's address", () => {
  it("is the site's origin, as the server is configured, whatever address was asked", () => {
    const env = { SITE_ORIGIN: `${SITE}/`, WEB_ORIGIN: "https://v2-staging-app.settleme.cash" };
    expect(linkOrigin(env, headers({ host: "v2-staging-app.settleme.cash" }))).toBe(SITE);
  });
  it("is the current address when one address serves everything", () => {
    for (const env of [{}, { WEB_ORIGIN: "http://localhost:3000" }, { SITE_ORIGIN: SITE }]) {
      expect(linkOrigin(env, headers({ host: "192.168.1.4:3000" }))).toBe("http://192.168.1.4:3000");
    }
    expect(linkOrigin({}, headers({ host: "dev.example", "x-forwarded-proto": "https,http" }))).toBe("https://dev.example");
    expect(linkOrigin({}, headers({}))).toBe("");
  });
  it("shows the host and copies the whole address", () => {
    expect(linkText(SITE, "ada")).toBe("v2-staging.settleme.cash/ada");
    expect(linkText(SITE, "ada", "k7q2")).toBe("v2-staging.settleme.cash/ada/k7q2");
    expect(linkUrl(SITE, "ada", "k7q2")).toBe(`${SITE}/ada/k7q2`);
    expect(linkUrl("http://site.localhost:3000", "ada")).toBe("http://site.localhost:3000/ada");
    expect(hostOf("")).toBe("");
  });
});
