import { DARK, LIGHT } from "@settle/contracts";
import { inflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as markRoute } from "../app/m/[file]/route";
import { GET as linkRoute } from "../app/og/l/[username]/[slug]/route";
import { GET as receiptRoute } from "../app/og/r/[serial]/route";
import { GET as shareRoute } from "../app/og/share/[username]/[format]/route";
import { GET as personRoute } from "../app/og/u/[username]/route";
import { drawable, fitText, payLabel, shareFoot, shareLinkSize } from "./og";
import { ADA, fakeApi, LINK, RECEIPT, SERIAL_NO, SLUG } from "./og.fixtures";

// These draw real pictures and read them back pixel by pixel: a second or so here, but several on a busy CI runner.
vi.setConfig({ testTimeout: 30_000 });

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const DAY = "public, max-age=86400";
const SHORT = "public, max-age=60";
const FOREVER = "public, max-age=31536000, immutable";

const at = (path: string) => new Request(`https://settleme.cash${path}`);
const person = (username: string, query = "") => personRoute(at(`/og/u/x${query}`), { params: Promise.resolve({ username }) });
const link = (username: string, slug: string, query = "") => linkRoute(at(`/og/l/x/y${query}`), { params: Promise.resolve({ username, slug }) });
const receipt = (serial: string) => receiptRoute(at("/og/r/x"), { params: Promise.resolve({ serial }) });
const mark = (file: string, query: string) => markRoute(at(`/m/x${query}`), { params: Promise.resolve({ file }) });

/** An 8-bit RGB or RGBA PNG's pixels, enough to check size and colour. */
function decode(png: Buffer) {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const channels = png[25] === 6 ? 4 : 3;
  const data: Buffer[] = [];
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const px = Buffer.alloc(stride * height);
  const byte = (at: number): number => px.readUInt8(at);
  for (let y = 0; y < height; y++) {
    const filter = raw.readUInt8(y * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? byte(y * stride + x - channels) : 0;
      const b = y ? byte((y - 1) * stride + x) : 0;
      const c = y && x >= channels ? byte((y - 1) * stride + x - channels) : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      const predicted = filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? paeth : 0;
      px.writeUInt8((raw.readUInt8(y * (stride + 1) + 1 + x) + predicted) & 255, y * stride + x);
    }
  }
  const pixel = (x: number, y: number): string => `#${[...px.subarray(y * stride + x * channels, y * stride + x * channels + 3)].map((v) => v.toString(16).padStart(2, "0")).join("")}`.toUpperCase();
  const opaque = channels === 3 || px.every((v, i) => i % 4 !== 3 || v === 255);
  return { width, height, pixel, opaque };
}

async function png(res: Response, cache: string, size = [1200, 630]): Promise<Buffer> {
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/png");
  expect(res.headers.get("cache-control")).toBe(cache);
  const body = Buffer.from(await res.arrayBuffer());
  expect([body.readUInt32BE(16), body.readUInt32BE(20)]).toEqual(size);
  return body;
}

beforeEach(() => fakeApi());
afterEach(() => vi.unstubAllGlobals());

describe("preview images", () => {
  it("draws a person, a fixed link and a receipt at 1200x630 with their cache times", async () => {
    const images = [await png(await person("ada"), DAY), await png(await link("ada", SLUG), DAY), await png(await receipt(SERIAL_NO), DAY)];
    expect(new Set(images.map((i) => i.toString("base64"))).size).toBe(3);
  });

  it("ignores ?amount and ?note", async () => {
    expect(await png(await person("ada", "?amount=5000&note=Pay%20up"), DAY)).toEqual(await png(await person("ada"), DAY));
    expect(await png(await link("ada", SLUG, "?amount=5000"), DAY)).toEqual(await png(await link("ada", SLUG), DAY));
  });

  it("a closed or paid link draws the person's card", async () => {
    for (const status of ["closed", "paid"] as const) {
      fakeApi({ link: { ...LINK, status } });
      expect(await png(await link("ada", SLUG), DAY), status).toEqual(await png(await person("ada"), DAY));
    }
  });

  it("an unknown username, slug or serial gives the plain Settle card, 200, cached briefly", async () => {
    const plain = await png(await person("settle"), DAY);
    for (const res of [await person("nobody_here"), await person("..%2F"), await link("ada", "zzzzzzzz"), await link("nobody_here", SLUG), await link("ada", "<script>"), await receipt("STL-0000-0000"), await receipt("nonsense")]) {
      expect(await png(res, SHORT)).toEqual(plain);
    }
  });

  it("never asks the API about something that isn't a username, slug or serial", async () => {
    const calls = fakeApi();
    await person("../admin");
    await link("ada", "..");
    await receipt("../x");
    expect(calls).toEqual([]);
  });

  it("an API failure or timeout gives the plain card with a short cache and no detail", async () => {
    const plain = await png(await person("settle"), DAY);
    fakeApi({ fail: true });
    for (const res of [await person("ada"), await link("ada", SLUG), await receipt(SERIAL_NO)]) expect(await png(res, SHORT)).toEqual(plain);
    fakeApi({ hang: true });
    expect(await png(await person("ada"), SHORT)).toEqual(plain);
  }, 20_000);

  it("a 60-character name and a note of emoji render without an error, and nothing outside is asked", async () => {
    const names = ["Oluwaseun Adebayo-Ogunleye Chukwuemeka Nnamdi Okonkwo-Bello", "Ada 🎉👩🏾‍💻🇳🇬 1️⃣ ©™ ₦ 张伟 محمد Ṣadé", "🎉🎉🎉", "<a href=x>y</a> ".repeat(12)];
    for (const displayName of names) {
      const calls = fakeApi({ profile: { ...ADA, displayName }, link: { ...LINK, note: "🎉🔥💸 張 ₦ 👍🏽" }, receipt: { ...RECEIPT, payerName: displayName, recipient: { username: "ada", displayName } } });
      await png(await person("ada"), DAY);
      await png(await link("ada", SLUG), DAY);
      await png(await receipt(SERIAL_NO), DAY);
      for (const url of calls) expect(new URL(url).origin).toBe("http://localhost:4000");
    }
  }, 30_000);

  it("a very large amount still renders", async () => {
    fakeApi({ link: { ...LINK, amount: "999999999999999000000" } });
    await png(await link("ada", SLUG), DAY);
  });
});

describe("the cap on drawing", () => {
  const burst = (n: number) => Array.from({ length: n }, () => mark("ada.png", "?s=40&t=l"));

  it("lets an email's burst of 10 Marks through", async () => {
    expect((await Promise.all(burst(10))).map((r) => r.status)).toEqual(Array(10).fill(200));
  });

  it("draws 2, keeps 20 waiting and turns the 23rd away at once, for /og and /m together", async () => {
    const held = burst(22);
    const [m, og, bad] = await Promise.all([mark("ada.png", "?s=40&t=l"), person("ada"), mark("ada.png", "?s=41&t=l")]);
    for (const res of [m, og]) {
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("5");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    // A request that was never going to be drawn is refused for what it is, not for the queue.
    expect(bad.status).toBe(404);
    expect((await Promise.all(held)).map((r) => r.status)).toEqual(Array(22).fill(200));
    expect((await mark("ada.png", "?s=40&t=l")).status).toBe(200);
  });

  it("holds no slot while the API is slow", async () => {
    fakeApi({ hang: true });
    const waiting = Array.from({ length: 30 }, () => person("ada"));
    expect((await Promise.all(burst(10))).map((r) => r.status)).toEqual(Array(10).fill(200));
    // All 30 give up on the API together and ask to draw at once: 22 fit.
    const statuses = (await Promise.all(waiting)).map((r) => r.status);
    expect(statuses.filter((s) => s !== 200 && s !== 503)).toEqual([]);
  }, 30_000);
});

describe("drawn text", () => {
  it("drops what Geist can't draw and keeps the base letter of an accented one", () => {
    expect(drawable("Ada 🎉 Ọlá 👩🏾‍💻")).toBe("Ada Ọlá");
    expect(drawable("Ṣadé ©\n張")).toBe("Sadé");
    expect(drawable("🎉🇳🇬")).toBe("");
    expect(drawable("Room #4, 2*")).toBe("Room #4, 2*");
    // The renderer can't place a separate accent over its letter, so only accents that are part of the letter stay.
    expect(drawable("Ade\u0301 \u1ecc\u0300la")).toBe("Ad\u00e9 \u1eccla");
  });
  it("cuts to a width without splitting a character", () => {
    expect(fitText("Ada", 58, 630)).toBe("Ada");
    const cut = fitText("W".repeat(60), 58, 630);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.length).toBeLessThan(20);
    expect(fitText("Ọ̀".repeat(60), 58, 630)).toMatch(/^(Ọ̀)+…$/u);
  });
});

describe("/m/", () => {
  const sizes = [40, 88, 104, 128, 144, 176];
  it("draws each size for a username, a serial and settle, cached for good", async () => {
    for (const s of sizes) for (const file of ["ada.png", `${SERIAL_NO}.png`, "settle.png"]) await png(await mark(file, `?s=${s}&t=l`), FOREVER, [s, s]);
  }, 30_000);

  it("uses the email card's ground, opaque, in each palette", async () => {
    for (const [t, ground] of [["l", "#EAE8E3"], ["d", "#15191C"]] as const) {
      expect({ l: LIGHT, d: DARK }[t].card).toBe(ground);
      const image = decode(await png(await mark("ada.png", `?s=176&t=${t}`), FOREVER, [176, 176]));
      expect(image.pixel(0, 0)).toBe(ground);
      expect(image.opaque).toBe(true);
    }
  });

  it("pads a person's Mark to 84% and lets a serial's fill the picture", async () => {
    const inMargin = async (file: string): Promise<boolean> => {
      const image = decode(await png(await mark(file, "?s=176&t=l"), FOREVER, [176, 176]));
      const margin = Math.floor(176 * 0.07);
      for (let y = 0; y < 176; y++) for (let x = 0; x < 176; x++) if ((x < margin || y < margin || x >= 176 - margin || y >= 176 - margin) && image.pixel(x, y) !== "#EAE8E3") return true;
      return false;
    };
    for (const name of ["ada", "tunde", "kola_shop", "hans"]) expect(await inMargin(`${name}.png`), name).toBe(false);
    const serials = [SERIAL_NO, "STL-0000-0001", "STL-ABCD-1234", "STL-9Z9Z-9999"];
    expect((await Promise.all(serials.map((s) => inMargin(`${s}.png`)))).some(Boolean)).toBe(true);
  }, 30_000);

  it("draws a name nobody has, without looking anything up", async () => {
    const calls = fakeApi();
    await png(await mark("nobody_here.png", "?s=40&t=d"), FOREVER, [40, 40]);
    expect(calls).toEqual([]);
  });

  it("refuses a bad seed, size or theme with 404", async () => {
    const bad: [string, string][] = [
      ["ada", "?s=40&t=l"],
      ["ada.jpg", "?s=40&t=l"],
      ["Ada.png", "?s=40&t=l"],
      ["ab.png", "?s=40&t=l"],
      ["..png", "?s=40&t=l"],
      ["<svg>.png", "?s=40&t=l"],
      ["stl-4q7k-2291.png", "?s=40&t=l"],
      ["ada.png", "?s=41&t=l"],
      ["ada.png", "?s=040&t=l"],
      ["ada.png", "?s=1e3&t=l"],
      ["ada.png", "?s=40&t=x"],
      ["ada.png", "?s=40"],
      ["ada.png", "?t=l"],
      ["ada.png", ""],
      ["ada.png", "?s=40&s=40&t=l"],
      ["ada.png", "?s=40&t=l&t=d"],
      ["ada.png", "?s=40&t=l&x=1"],
    ];
    for (const [file, query] of bad) {
      const res = await mark(file, query);
      expect(res.status, `${file}${query}`).toBe(404);
      expect(await res.text(), `${file}${query}`).toBe("Not found");
    }
  });
});

describe("share pictures", () => {
  const share = (username: string, format: string) => shareRoute(at(`/og/share/${username}/${format}`), { params: Promise.resolve({ username, format }) });
  const SQUARE = [1080, 1080];
  const STORY = [1080, 1920];

  it("draws the square and the story on Paper, cached for a day", async () => {
    for (const [format, size] of [["square", SQUARE], ["story", STORY]] as const) {
      const res = await share("ada", format);
      expect(res.headers.get("x-settle-picture")).toBeNull();
      const image = decode(await png(res, DAY, size));
      expect(image.pixel(4, 4)).toBe(LIGHT.bg);
      expect(image.opaque).toBe(true);
    }
  });

  it("keeps the story's top 250 and bottom 340 pixels clear", async () => {
    const image = decode(await png(await share("ada", "story"), DAY, STORY));
    for (const [from, to] of [[0, 250], [1580, 1920]] as const) {
      for (let y = from; y < to; y += 2) for (let x = 0; x < 1080; x += 4) expect(image.pixel(x, y), `${x},${y}`).toBe(LIGHT.bg);
    }
  });

  it("says the name and bank are verified only when they are", async () => {
    expect(shareFoot(true)).toBe("Dollars from anywhere. Name and bank verified.");
    expect(shareFoot(false)).toBe("Dollars from anywhere.");
    const verified = await png(await share("ada", "square"), DAY, SQUARE);
    fakeApi({ profile: { ...ADA, verifiedBank: false } });
    expect(await png(await share("ada", "square"), DAY, SQUARE)).not.toEqual(verified);
  });

  it("shrinks the link to fit rather than cutting it", async () => {
    expect(shareLinkSize("settleme.cash", "ada", 92, 888)).toBe(92);
    const long = "w".repeat(20);
    const size = shareLinkSize("v2-staging.settleme.cash", long, 92, 888);
    expect(size).toBeLessThan(92);
    expect(size).toBeGreaterThan(20);
  });

  it("an unknown username or an unreachable API gives the plain card in the same shape, marked and cached briefly", async () => {
    for (const [format, size] of [["square", SQUARE], ["story", STORY]] as const) {
      const unknown = await share("nobody_here", format);
      expect(unknown.headers.get("x-settle-picture")).toBe("plain");
      const plain = await png(unknown, SHORT, size);
      fakeApi({ fail: true });
      expect(await png(await share("ada", format), SHORT, size)).toEqual(plain);
      fakeApi();
    }
  });

  it("answers 404 for any other shape", async () => {
    expect((await share("ada", "banner")).status).toBe(404);
  });

  it("asks no other host, whatever the name", async () => {
    const calls = fakeApi({ profile: { ...ADA, displayName: `Ada 🎉 ${"Ọ̀ṣúnwùmí ".repeat(6)}` } });
    await png(await share("ada", "square"), DAY, SQUARE);
    expect(calls.map((c) => new URL(c).pathname)).toEqual(["/v1/public/ada"]);
  });
});

describe("the address printed on a picture", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is this environment's site, on preview cards as on share pictures", async () => {
    const draw = async (host: string) => {
      vi.stubEnv("SITE_ORIGIN", `https://${host}`);
      vi.stubEnv("WEB_ORIGIN", `https://app.${host}`);
      return png(await person("ada"), DAY);
    };
    expect(await draw("v2-staging.settleme.cash")).not.toEqual(await draw("settleme.cash"));
  });
});

describe("the picture's Pay button", () => {
  it("names the whole name, cut to fit when it is long", () => {
    expect(payLabel("Okonkwo Ada", "ada")).toBe("Pay Okonkwo Ada");
    expect(payLabel("Oluwaseunfunmilayo Adebayo-Ogunleyebamidele Chukwuemeka", "ada")).toMatch(/^Pay Oluwaseunfunmilayo .+…$/);
    expect(payLabel("🎉", "ada")).toBe("Pay @ada");
  });
});
