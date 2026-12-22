import { describe, expect, it, vi } from "vitest";
import { loadPicture, pictureFile, picturePath, pictureVersion, shareData, shareLink } from "./share";

const png = (status = 200, headers: Record<string, string> = {}) => new Response("png", { status, headers: { "content-type": "image/png", ...headers } });
const answers = (...list: Response[]) => vi.fn(async () => list.shift() as Response);

describe("the link", () => {
  it("is on the site's host, as shown and as copied", () => {
    expect(shareLink("https://v2-staging.settleme.cash", "ada")).toEqual({ host: "v2-staging.settleme.cash", url: "https://v2-staging.settleme.cash/ada" });
    expect(shareLink("http://site.localhost:3000", "ada")).toEqual({ host: "site.localhost:3000", url: "http://site.localhost:3000/ada" });
  });
});

describe("the picture's address and file name", () => {
  it("names the file after the person and the shape", () => {
    expect(pictureFile("ada", "square")).toBe("settle-ada-square.png");
    expect(pictureFile("ada", "story")).toBe("settle-ada-story.png");
  });
  it("changes ?v= when anything the picture shows changes", () => {
    const v = pictureVersion("ada", "Ada Okonkwo", false);
    expect(picturePath("ada", "story", v)).toBe(`/og/share/ada/story?v=${v}`);
    expect(pictureVersion("ada", "Ada Okonkwo", false)).toBe(v);
    expect(pictureVersion("ada", "Ada Okonkwo", true)).not.toBe(v);
    expect(pictureVersion("ada", "Ada O.", false)).not.toBe(v);
  });
});

describe("loading a picture", () => {
  it("gives the picture", async () => {
    const fetcher = answers(png());
    expect(await (await loadPicture("/p", fetcher, async () => {})).text()).toBe("png");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("tries once more after a busy server's Retry-After, and no further", async () => {
    const waits: number[] = [];
    const wait = async (ms: number) => void waits.push(ms);
    await loadPicture("/p", answers(png(503, { "retry-after": "5" }), png()), wait);
    expect(waits).toEqual([5000]);
    const busy = answers(png(503, { "retry-after": "5" }), png(503, { "retry-after": "5" }), png());
    await expect(loadPicture("/p", busy, wait)).rejects.toThrow();
    expect(busy).toHaveBeenCalledTimes(2);
  });
  it("fails on an error, and on the plain card standing in for the person's", async () => {
    for (const res of [png(500), png(404), png(200, { "x-settle-picture": "plain" })]) await expect(loadPicture("/p", answers(res), async () => {})).rejects.toThrow();
  });
});

describe("what the share sheet is given", () => {
  const url = "https://settleme.cash/ada";
  const file = new File(["x"], "settle-ada-square.png", { type: "image/png" });
  it("the picture and the link where files can be shared", () => {
    expect(shareData(file, url, () => true)).toEqual({ files: [file], url });
  });
  it("the link alone where they can't, or the picture isn't ready", () => {
    const alone = { title: "Pay me on Settle", url };
    expect(shareData(file, url, () => false)).toEqual(alone);
    expect(shareData(file, url, undefined)).toEqual(alone);
    expect(shareData(null, url, () => true)).toEqual(alone);
  });
});
