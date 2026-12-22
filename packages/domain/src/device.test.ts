import { describe, expect, it } from "vitest";
import { describeDevice, UNKNOWN_DEVICE } from "./device.js";

const webkit = "AppleWebKit/537.36 (KHTML, like Gecko)";
const android = `Mozilla/5.0 (Linux; Android 10; K) ${webkit} Chrome/131.0.0.0 Mobile Safari/537.36`;
const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)";

describe("describeDevice", () => {
  it("names the browser and the system from its own list", () => {
    const cases: Array<[string, string]> = [
      [android, "Chrome on Android"],
      [`${android} EdgA/131.0.0.0`, "Edge on Android"],
      [`Mozilla/5.0 (Linux; Android 10; K) ${webkit} SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36`, "Samsung Internet"],
      [`${android} OPR/85.0.0.0`, "Opera on Android"],
      ["Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0", "Firefox on Android"],
      [`${iphone} Version/18.0 Mobile/15E148 Safari/604.1`, "Safari on iPhone"],
      [`${iphone} CriOS/131.0 Mobile/15E148 Safari/604.1`, "Chrome on iPhone"],
      [`${iphone} FxiOS/133.0 Mobile/15E148 Safari/605.1.15`, "Firefox on iPhone"],
      [`${iphone} Version/18.0 EdgiOS/131.0 Mobile/15E148 Safari/604.1`, "Edge on iPhone"],
      ["Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/604.1", "Safari on iPad"],
      ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15", "Safari on Mac"],
      [`Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${webkit} Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0`, "Edge on Windows"],
      ["Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0", "Firefox on Linux"],
      [`Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) ${webkit} Chrome/131.0.0.0 Safari/537.36`, "Chrome on ChromeOS"],
    ];
    for (const [ua, name] of cases) expect(describeDevice(ua), ua).toBe(name);
  });

  it("says 'a new device' when unsure, and never repeats what it was given", () => {
    const unsure = [
      "",
      "curl/8.6.0",
      "okhttp/4.12.0",
      "Chrome",
      "Mozilla/5.0 (Windows NT 10.0)",
      `${iphone} Mobile/15E148 Instagram 350.0`,
      `Mozilla/5.0 (Linux; Android 14; wv) ${webkit} Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36`,
      `<a href="https://evil.example">Chrome on Android</a>`,
    ];
    for (const ua of unsure) expect(describeDevice(ua), ua).toBe(UNKNOWN_DEVICE);
    expect(UNKNOWN_DEVICE).toBe("a new device");
    expect(describeDevice(`${android} <script>`)).toBe("Chrome on Android");
  });
});
