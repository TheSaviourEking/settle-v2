import { describe, expect, it } from "vitest";
import { isPushEndpoint, PushSubscriptionBody, renderPush, type PushData, type PushEvent } from "./push.js";

const ORIGINS = { app: "https://app.settle.test", site: "https://settle.test" };
const shown = (event: PushEvent, data: PushData) => renderPush(event, data, { hideAmounts: false, origins: ORIGINS });
const hidden = (event: PushEvent, data: PushData) => renderPush(event, data, { hideAmounts: true, origins: ORIGINS });
const words = (m: { title: string; body: string }) => [m.title, m.body];

const PAID = { payer: "Hans Becker", amount: "400.00", note: "Logo design", serial: "STL-4Q7K-2291", id: "d1" };
const DONE = { ngn: "566,696.00", bank: "Kuda", last4: "4821", seconds: "7", amount: "400.00", serial: "STL-9M2C-0448", id: "p1" };
const BACK = { amount: "400.00", bank: "Kuda", last4: "4821", serial: "STL-9M2C-0448", id: "p1" };
const SLOW = { ngn: "566,696.00", bank: "Kuda", last4: "4821", serial: "STL-9M2C-0448", id: "p1" };
const RECEIVED = { sender: "Tunde", username: "tunde", amount: "60.00", note: "Second shooter, Saturday", serial: "STL-2P8V-7731", id: "d2" };
const REQUEST = { requester: "Tunde", amount: "25.00", note: "Prints", id: "l1" };
const DEVICE = { device: "a Pixel 8", time: "21:40", id: "s1", token: "TKN" };
const LIMIT = { left: "20", daily: "200", ask: "Verify your NIN and BVN", nextDaily: "2,000", id: "u1:2026-12-22" };

const ALL: Array<[PushEvent, PushData]> = [
  ["paid", PAID], ["cashout_done", DONE], ["cashout_slow", SLOW], ["cashout_returned", BACK],
  ["received", RECEIVED], ["request", REQUEST], ["new_device", DEVICE], ["limit_near", LIMIT], ["unfrozen", { id: "u1:1" }],
];

describe("push copy, as the design's PUSH table", () => {
  it("shown", () => {
    expect(words(shown("paid", PAID))).toEqual(["Hans Becker paid you $400.00", "For Logo design. It's in your balance now."]);
    expect(words(shown("cashout_done", DONE))).toEqual(["₦566,696.00 is in Kuda ···4821", "Arrived in 7 seconds. You sent $400.00."]);
    expect(words(shown("cashout_returned", BACK))).toEqual(["$400.00 is back in your balance", "Your cash-out to Kuda ···4821 didn't go through. Nothing is lost. Tap to try again."]);
    expect(words(shown("received", RECEIVED))).toEqual(["Tunde sent you $60.00", "@tunde · Second shooter, Saturday"]);
    expect(words(shown("request", REQUEST))).toEqual(["Tunde requested $25.00", "For Prints. Tap to review and pay."]);
    expect(words(shown("new_device", DEVICE))).toEqual(["New sign-in on a Pixel 8", "At 21:40, Lagos time. If this wasn't you, tap to sign it out."]);
    expect(words(shown("limit_near", LIMIT))).toEqual(["$20 left of today's $200", "Verify your NIN and BVN to raise it to $2,000 a day."]);
  });

  it("money can leave again, the same hidden or shown", () => {
    expect(words(shown("unfrozen", { id: "u1:1" }))).toEqual(["Money can leave your account again", "You can cash out, send and withdraw again."]);
    expect(hidden("unfrozen", { id: "u1:1" })).toEqual(shown("unfrozen", { id: "u1:1" }));
  });

  it("the taking-longer notice, which the table only names", () => {
    expect(words(shown("cashout_slow", SLOW))).toEqual(["Your cash-out is taking longer", "₦566,696.00 to Kuda ···4821 is still on its way. Nothing is lost."]);
    expect(words(hidden("cashout_slow", SLOW))).toEqual(["Your cash-out is taking longer", "It's still on its way. Nothing is lost."]);
  });

  it("hidden: names nobody (R33)", () => {
    expect(words(hidden("paid", PAID))).toEqual(["You got paid", "Open Settle to see who and how much."]);
    expect(words(hidden("cashout_done", DONE))).toEqual(["Your cash-out arrived", "Open Settle for the details."]);
    expect(words(hidden("cashout_returned", BACK))).toEqual(["Your cash-out didn't go through", "The money is back in your balance. Nothing is lost."]);
    expect(words(hidden("received", RECEIVED))).toEqual(["You got paid", "Open Settle to see how much."]);
    expect(words(hidden("request", REQUEST))).toEqual(["You have a new request", "Open Settle to review it."]);
    expect(words(hidden("new_device", DEVICE))).toEqual(words(shown("new_device", DEVICE)));
    expect(words(hidden("limit_near", LIMIT))).toEqual(["You're close to today's limit", "Verify your NIN and BVN to raise it."]);
  });

  it("hidden copy contains no digit from the amount, no name, note or bank", () => {
    for (const [event, data] of ALL.filter(([e]) => e !== "new_device")) {
      const text = words(hidden(event, data)).join(" ");
      expect(text, event).not.toMatch(/\d/);
      expect(text, event).not.toMatch(/Hans|Tunde|tunde|Kuda|Logo|Prints|Second/);
    }
  });

  it("with no note or no next tier", () => {
    expect(shown("paid", { ...PAID, note: "" }).body).toBe("It's in your balance now.");
    expect(shown("paid", { ...PAID, payer: "" }).title).toBe("Someone paid you $400.00");
    expect(shown("received", { ...RECEIVED, note: "" }).body).toBe("@tunde");
    expect(shown("request", { ...REQUEST, note: "" }).body).toBe("Tap to review and pay.");
    expect(shown("limit_near", { ...LIMIT, ask: "", nextDaily: "" }).body).toBe("It resets at midnight, Lagos time.");
    expect(hidden("limit_near", { ...LIMIT, ask: "" }).body).toBe("It resets at midnight, Lagos time.");
    expect(shown("cashout_done", { ...DONE, seconds: "1" }).body).toBe("Arrived in 1 second. You sent $400.00.");
  });

  it("titles stay under 40 and bodies under 90 with a 60-character name, cut by code point", () => {
    const long = "😀".repeat(30) + "Oluwaseun Adebayo-Ogunleye-X".padEnd(30, "x");
    expect([...long]).toHaveLength(60);
    const stretch = { payer: long, sender: long, requester: long, username: "u".repeat(30), note: long + long, bank: long, device: long, ask: "Verify your NIN and BVN" };
    for (const [event, data] of ALL) {
      for (const amounts of [{}, { amount: "1,000,000.00", ngn: "1,500,000,000.00", left: "10,000", daily: "10,000", nextDaily: "1,000,000" }]) {
        for (const render of [shown, hidden]) {
          const m = render(event, { ...data, ...stretch, ...amounts });
          expect([...m.title].length, `${event} title ${m.title}`).toBeLessThan(40);
          expect([...m.body].length, `${event} body ${m.body}`).toBeLessThan(90);
          // A cut never splits a character.
          expect(`${m.title}${m.body}`, event).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
        }
      }
    }
    expect(shown("paid", { ...PAID, payer: long }).title.endsWith("… paid you $400.00")).toBe(true);
  });

  it("user text is one plain line, with no control or direction characters", () => {
    const m = shown("paid", { ...PAID, payer: "Ha\u202Ens\n", note: '<a href="https://evil.test">\r\nhi\u0007</a>' });
    expect(m.title).toBe("Hans paid you $400.00");
    expect(m.body).toBe('For <a href="https://evil.test"> hi</a>. It\'s in your balance now.');
  });

  it("opens app pages only, and says how urgent and for how long", () => {
    for (const [event, data] of ALL) expect(new URL(shown(event, data).url).origin, event).toBe(ORIGINS.app);
    expect(shown("paid", PAID).url).toBe("https://app.settle.test/r/STL-4Q7K-2291");
    expect(shown("cashout_done", DONE).url).toBe("https://app.settle.test/activity/STL-9M2C-0448");
    expect(shown("request", REQUEST).url).toBe("https://app.settle.test/requests");
    expect(shown("limit_near", LIMIT).url).toBe("https://app.settle.test/settings/verify");
    expect(shown("limit_near", { ...LIMIT, ask: "" }).url).toBe("https://app.settle.test/settings/limits");
    expect(shown("paid", { ...PAID, serial: "../../evil" }).url).toBe("https://app.settle.test/r/..%2F..%2Fevil");
    for (const [event, data] of ALL) {
      expect(shown(event, data).ttlSeconds, event).toBeGreaterThan(0);
      expect(shown(event, data).ttlSeconds, event).toBeLessThanOrEqual(86_400);
      expect(["high", "normal", "low"]).toContain(shown(event, data).urgency);
    }
  });

  it("slow, done and returned for one cash-out share a tag, so the later one replaces the earlier", () => {
    const tags = [shown("cashout_slow", SLOW), shown("cashout_done", DONE), shown("cashout_returned", BACK)].map((m) => m.tag);
    expect(new Set(tags).size).toBe(1);
    expect(shown("cashout_done", { ...DONE, id: "p2" }).tag).not.toBe(tags[0]);
    expect(shown("paid", PAID).tag).not.toBe(shown("paid", { ...PAID, id: "d9" }).tag);
  });
});

describe("push addresses", () => {
  it("allows https on the browsers' push services", () => {
    for (const url of [
      "https://fcm.googleapis.com/fcm/send/abc:def",
      "https://updates.push.services.mozilla.com/wpush/v2/abc",
      "https://wns2-by3p.notify.windows.com/w/?token=abc%2fdef",
      "https://web.push.apple.com/QGf-abc",
    ]) expect(isPushEndpoint(url), url).toBe(true);
  });

  it("refuses anything else", () => {
    for (const url of [
      "http://fcm.googleapis.com/fcm/send/abc",
      "https://10.0.0.1/x",
      "https://api:4000/x",
      "https://localhost/x",
      "https://[::1]/x",
      "https://fcm.googleapis.com.evil.test/x",
      "https://evil.test/https://fcm.googleapis.com/",
      "https://evilpush.apple.com/x",
      "https://push.apple.com/x",
      "https://fcm.googleapis.com:443/x",
      "https://fcm.googleapis.com:8443/x",
      "https://user:pw@fcm.googleapis.com/x",
      "https://fcm.googleapis.com@evil.test/x",
      "https://fcm.googleapis.com\\@evil.test/x",
      "https://FCM.googleapis.com.evil.test/x",
      "https://fcm.googleapis.com./x",
      "https://fcm.googleapis.com/x\n",
      "https://fcm.googleapis.com/a b",
      "ftp://fcm.googleapis.com/x",
      "fcm.googleapis.com/x",
      `https://fcm.googleapis.com/${"a".repeat(2100)}`,
      "",
    ]) expect(isPushEndpoint(url), url).toBe(false);
  });

  it("a subscription's keys have the browser's exact shape", () => {
    const good = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", p256dh: `B${"a".repeat(86)}`, auth: "a".repeat(22) };
    // Whose it is must be said.
    expect(PushSubscriptionBody.safeParse(good).success).toBe(false);
    expect(PushSubscriptionBody.safeParse({ ...good, owner: "o".repeat(43) }).success).toBe(true);
    expect(PushSubscriptionBody.safeParse({ ...good, owner: "o".repeat(44) }).success).toBe(false);
    for (const bad of [
      { ...good, endpoint: "https://10.0.0.1/x" },
      { ...good, p256dh: `B${"a".repeat(85)}` },
      { ...good, p256dh: `C${"a".repeat(86)}` },
      { ...good, p256dh: `B${"a".repeat(85)}=` },
      { ...good, auth: "a".repeat(21) },
      { ...good, auth: "a".repeat(5000) },
      { ...good, extra: 1 },
      { endpoint: good.endpoint },
    ]) expect(PushSubscriptionBody.safeParse(bad).success, JSON.stringify(bad).slice(0, 80)).toBe(false);
  });
});

describe("how long a cash-out took", () => {
  const body = (seconds: string) => shown("cashout_done", { ...DONE, seconds }).body;
  it.each([
    ["59", "Arrived in 59 seconds. You sent $400.00."],
    ["60", "Arrived in 1 minute. You sent $400.00."],
    ["1500", "Arrived in 25 minutes. You sent $400.00."],
    ["3600", "Arrived in 60 minutes. You sent $400.00."],
    ["3601", "It arrived. You sent $400.00."],
    ["93784", "It arrived. You sent $400.00."],
    ["", "It arrived. You sent $400.00."],
  ])("%s seconds", (seconds, said) => expect(body(seconds)).toBe(said));
});

describe("the new sign-in push", () => {
  const NO_TOKEN = { ...DEVICE, token: "" };
  const render = (data: PushData) => renderPush("new_device", data, { hideAmounts: false, origins: { app: "https://app.example.test", site: "https://example.test" } });

  it("opens the page that signs that device out when it carries a token, else Settings", () => {
    expect(render({ ...DEVICE, token: "TKN_abc-123" }).url).toBe("https://app.example.test/not-me/device?t=TKN_abc-123");
    expect(render(NO_TOKEN).url).toBe("https://app.example.test/settings");
  });

  it("offers to sign the device out only when the tap can", () => {
    expect(render({ ...DEVICE, token: "TKN_abc-123" }).body).toBe("At 21:40, Lagos time. If this wasn't you, tap to sign it out.");
    expect(render(NO_TOKEN).body).toBe("At 21:40, Lagos time. If this wasn't you, email support@settleme.cash.");
  });

  it("never shows the token in its words", () => {
    const m = render({ ...DEVICE, token: "TKN_abc-123" });
    expect(`${m.title} ${m.body} ${m.tag}`).not.toContain("TKN_abc-123");
  });
});
