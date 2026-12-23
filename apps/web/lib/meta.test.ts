import type { Metadata } from "next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateMetadata as rootMetadata } from "../app/layout";
import { generateMetadata as siteMetadata } from "../app/(site)/layout";
import { generateMetadata as linkMetadata } from "../app/[username]/[slug]/page";
import { generateMetadata as personMetadata } from "../app/[username]/page";
import { generateMetadata as receiptMetadata } from "../app/r/[serial]/page";
import { cardMeta, previewMeta, receiptCard, siteOrigin } from "./meta";
import { ADA, fakeApi, LINK, RECEIPT, SERIAL_NO, SLUG } from "./og.fixtures";

vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/font/google", () => ({ Geist: () => ({ variable: "geist" }) }));

const SITE = "https://settleme.cash";

// Next hands a page's metadata the query too: it is passed here as it would be, to show nothing reads it.
const person = (username: string, query: Record<string, string> = {}) => {
  const props = { params: Promise.resolve({ username }), searchParams: Promise.resolve(query) };
  return personMetadata(props);
};
const link = (username: string, slug: string, query: Record<string, string> = {}) => {
  const props = { params: Promise.resolve({ username, slug }), searchParams: Promise.resolve(query) };
  return linkMetadata(props);
};
const receipt = (serial: string) => receiptMetadata({ params: Promise.resolve({ serial }) });

/** The image address as Next resolves it: against the root layout's metadataBase. */
async function image(m: Metadata): Promise<string> {
  const images = m.openGraph?.images;
  const first = (Array.isArray(images) ? images[0] : images) as { url: string; width: number; height: number };
  expect(first).toMatchObject({ width: 1200, height: 630 });
  return new URL(first.url, (await rootMetadata()).metadataBase ?? "http://localhost:3000").href;
}

beforeEach(() => {
  vi.stubEnv("SITE_ORIGIN", SITE);
  vi.stubEnv("WEB_ORIGIN", "https://app.settleme.cash");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("siteOrigin", () => {
  it("is SITE_ORIGIN, else WEB_ORIGIN, else nothing", () => {
    expect(siteOrigin({ SITE_ORIGIN: `${SITE}/`, WEB_ORIGIN: "https://app.settleme.cash" })).toBe(SITE);
    expect(siteOrigin({ WEB_ORIGIN: "http://localhost:3000" })).toBe("http://localhost:3000");
    expect(siteOrigin({})).toBe("");
    expect(siteOrigin({ SITE_ORIGIN: "nonsense" })).toBe("");
  });
  // "host:port" without a scheme parses, with the origin "null".
  it.each(["settleme.cash:443", "localhost:3000", "settleme.cash", "ftp://settleme.cash", "file:///tmp", "data:text/plain,x"])("takes %j for no value at all", (value) => {
    expect(siteOrigin({ SITE_ORIGIN: value, WEB_ORIGIN: "https://app.settleme.cash" })).toBe("https://app.settleme.cash");
    expect(siteOrigin({ SITE_ORIGIN: value, WEB_ORIGIN: value })).toBe("");
  });
  it("never gives the root layout an address it can't use", async () => {
    vi.stubEnv("SITE_ORIGIN", "settleme.cash:443");
    vi.stubEnv("WEB_ORIGIN", "localhost:3000");
    expect((await rootMetadata()).metadataBase).toBeUndefined();
  });
  it("is read when asked, not when the module loads", async () => {
    vi.stubEnv("SITE_ORIGIN", "https://staging.settleme.cash");
    expect((await rootMetadata()).metadataBase?.origin).toBe("https://staging.settleme.cash");
  });
});

describe("previewMeta", () => {
  it("fills the tags, and says noindex only when asked", () => {
    const o = { title: "T", description: "D", image: "/og/u/ada", alt: "A" };
    expect(previewMeta({ ...o, index: true })).toMatchObject({
      title: "T",
      description: "D",
      openGraph: { title: "T", description: "D", images: [{ url: "/og/u/ada", width: 1200, height: 630, alt: "A" }] },
      twitter: { card: "summary_large_image", images: [{ url: "/og/u/ada", alt: "A" }] },
    });
    expect(previewMeta({ ...o, index: true }).robots).toBeUndefined();
    expect(previewMeta({ ...o, index: false }).robots).toEqual({ index: false });
  });
});

describe("page tags", () => {
  it("og:image is on the site's origin", async () => {
    fakeApi();
    const found = {
      person: await image(await person("ada")),
      link: await image(await link("ada", SLUG)),
      receipt: await image(await receipt(SERIAL_NO)),
      landing: await image(await siteMetadata()),
    };
    expect(found.person).toMatch(new RegExp(`^${SITE}/og/u/ada\\?v=[0-9a-f]{12}$`));
    expect(found.link).toMatch(new RegExp(`^${SITE}/og/l/ada/${SLUG}\\?v=[0-9a-f]{12}$`));
    expect(found.receipt).toMatch(new RegExp(`^${SITE}/og/r/${SERIAL_NO}\\?v=[0-9a-f]{12}$`));
    expect(found.landing).toMatch(new RegExp(`^${SITE}/og/u/settle\\?v=[0-9a-f]{12}$`));
    for (const url of Object.values(found)) expect(url).not.toContain("localhost");
  });

  it("?amount and ?note change nothing in the tags or the image URL", async () => {
    fakeApi();
    const query = { amount: "5000", note: "Send me money" };
    expect(await person("ada", query)).toEqual(await person("ada"));
    expect(await link("ada", SLUG, query)).toEqual(await link("ada", SLUG));
    expect(JSON.stringify(await person("ada", query))).not.toMatch(/5,?000|Send me money/);
  });

  it('a fixed link\'s title is "Pay Ada Okonkwo $400.00 for Logo design"', async () => {
    fakeApi();
    expect((await link("ada", SLUG)).title).toBe("Pay Ada Okonkwo $400.00 for Logo design");
    fakeApi({ link: { ...LINK, note: null } });
    expect((await link("ada", SLUG)).title).toBe("Pay Ada Okonkwo $400.00");
  });

  it.each([
    ["closed", { status: "closed" as const }],
    ["paid", { status: "paid" as const }],
    ["expired", { expiresAt: "2020-01-01T00:00:00.000Z" }],
    ["open-amount", { amount: null, display: null }],
  ])("a %s link gets the person's card", async (_, over) => {
    fakeApi({ link: { ...LINK, ...over } });
    const m = await link("ada", SLUG);
    expect(m).toEqual(await person("ada"));
    expect(m.title).toBe("Pay Ada Okonkwo");
  });

  it("uses the whole name, never its first word: a bank may give the surname first", () => {
    const m = cardMeta({ kind: "person", username: "ada", name: "Okonkwo Ada Chidinma" });
    expect(m.description).toBe("Pay from anywhere, Okonkwo Ada Chidinma gets dollars.");
    expect(m.openGraph?.images).toMatchObject([{ alt: "Okonkwo Ada Chidinma's Mark, with Pay Okonkwo Ada Chidinma" }]);
  });

  it('a receipt\'s title is "Receipt: $400.00 to Ada Okonkwo", still noindex', async () => {
    fakeApi();
    const m = await receipt(SERIAL_NO.toLowerCase());
    expect(m.title).toBe("Receipt: $400.00 to Ada Okonkwo");
    expect(m.description).toBe(`Hans Becker paid Ada Okonkwo on 16 Nov 2026. ${SERIAL_NO}.`);
    expect(m.robots).toEqual({ index: false });
    fakeApi({ receipt: { ...RECEIPT, payerName: null } });
    expect((await receipt(SERIAL_NO)).description).toMatch(/^Someone paid Ada Okonkwo/);
  });

  it("a receipt's picture gets a new address when what it shows changes, as when a payer's name arrives later", () => {
    const image = (payerName: string | null) => JSON.stringify(cardMeta(receiptCard({ ...RECEIPT, payerName })).openGraph?.images);
    expect(image(null)).not.toBe(image("Hans Becker"));
    expect(image("Hans Becker")).toBe(image("Hans Becker"));
  });

  it("dates a receipt as Lagos reads it, in the description and on the card", async () => {
    fakeApi({ receipt: { ...RECEIPT, createdAt: "2026-12-31T23:30:00.000Z" } });
    expect((await receipt(SERIAL_NO)).description).toBe(`Hans Becker paid Ada Okonkwo on 1 Jan 2027. ${SERIAL_NO}.`);
    expect(receiptCard({ ...RECEIPT, createdAt: "2026-12-31T23:30:00.000Z" })).toMatchObject({ date: "1 Jan 2027" });
  });

  it("verified words appear only when verifiedBank is true", async () => {
    fakeApi();
    for (const m of [await person("ada"), await link("ada", SLUG)]) expect(m.description).toBe("Name and bank verified. Pay from anywhere, Ada Okonkwo gets dollars.");
    fakeApi({ profile: { ...ADA, verifiedBank: false } });
    for (const m of [await person("ada"), await link("ada", SLUG), await receipt(SERIAL_NO)]) expect(JSON.stringify(m)).not.toMatch(/verified/i);
  });

  it("a name nobody has, a bad slug or serial, and an API that is down give the plain tags", async () => {
    fakeApi();
    const plain = { title: "Settle", openGraph: { title: "Settle" } };
    expect(await person("nobody_here")).toMatchObject(plain);
    expect(await link("ada", "zzzzzzzz")).toMatchObject(plain);
    expect(await link("ada", "../etc")).toMatchObject(plain);
    expect((await receipt("nonsense")).robots).toEqual({ index: false });
    fakeApi({ fail: true });
    expect(await person("ada")).toMatchObject(plain);
    expect(await link("ada", SLUG)).toMatchObject(plain);
    expect((await receipt(SERIAL_NO)).robots).toEqual({ index: false });
  });
});
