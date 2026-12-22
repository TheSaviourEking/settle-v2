import { describe, expect, it } from "vitest";
import { renderNotification, smsLength, toGsm7, type NotifyTemplate } from "./index.js";

const PROD = { app: "https://app.settleme.cash", site: "https://settleme.cash" };
const STAGING = { app: "https://v2-staging-app.settleme.cash", site: "https://v2-staging.settleme.cash" };

/** The GSM 03.38 basic set (without the escape), and the extension set, written out here on their own. */
const BASIC = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const EXTENSION = "^{}\\[~]|€";
const offSet = (text: string): string[] => [...text].filter((c) => !BASIC.includes(c) && !EXTENSION.includes(c));

/** The not-me token is an HMAC-SHA256 as base64url: 43 characters of `A-Z a-z 0-9 - _`. */
const TOKEN = "q7_Xb-9KfLm2Tn4Rw8Yz1Cd3Gh5Jk6Pq0Sv-Ae_BuMz";
const EMOJI = "👩🏽‍💻🔥";
/** A label may be 40 code points (the application's LABEL_MAX, and the database's). */
const LABEL_MAX = 40;
const fill = (start: string, by: string): string => [...start, ...by.repeat(LABEL_MAX)].slice(0, LABEL_MAX).join("");
/** The longest each label can be on the wire: plain, two-septet, one that grows when transliterated, and emoji. */
const LABELS = {
  plain: fill("Cold store ", "w"),
  extension: fill("", "€"),
  growing: fill("", "…"),
  emoji: fill(EMOJI, "é"),
  dotted: fill("", "a."),
};

const DATA: Record<string, string> = {
  code: "482913",
  token: TOKEN,
  changedAt: "2026-09-28T22:59:00.000Z",
  until: "2026-09-29T22:59:00.000Z",
  usableFrom: "2026-09-29T22:59:00.000Z",
  what: "phone number",
  masked: "a···@gmail.com",
  address: "0x12…ab34",
  label: LABELS.emoji,
  name: `Ṣọlá ${EMOJI}`,
  requester: `Ṣọlá ${EMOJI}`,
  payer: `Ṣọlá ${EMOJI}`,
  recipient: `Ṣọlá ${EMOJI}`,
  username: "sola",
  amount: "987,654.32",
  total: "987,654.32",
  ngnOut: "987,654.32",
  ngnNet: "987,654.32",
  balance: "987,654.32",
  moved: "987,654.32",
  dailyUsd: "987,654.32",
  note: `Rent ${EMOJI}`,
  url: "https://app.settleme.cash/requests",
};

/** Every template, and whether it goes by SMS: a new template cannot be added without saying. */
const HAS_SMS: Record<NotifyTemplate, boolean> = {
  sign_in_code: true,
  step_up_code: true,
  withdraw_address_added: true,
  contact_changed: true,
  recovery_complete: true,
  account_frozen: true,
  payment_received: false,
  request_received: false,
  cashout_done: false,
  cashout_slow: false,
  cashout_returned: false,
  identity_verified: false,
  limit_reached: false,
  verification_review: false,
  admin_invite: false,
  welcome: false,
  payment_sent: false,
};
const ALL = Object.keys(HAS_SMS) as NotifyTemplate[];
const WITH_SMS = ALL.filter((t) => HAS_SMS[t]);

const everySms = () =>
  [PROD, STAGING].flatMap((origins) =>
    Object.values(LABELS).flatMap((label) => WITH_SMS.map((template) => ({ template, origins, label, sms: renderNotification(template, { ...DATA, label }, origins).sms }))),
  );

const changed = { changedAt: "2026-12-08T13:32:00.000Z", until: "2026-12-09T13:32:00.000Z", token: "TKN_abc-123" };

describe("the not-me link by SMS", () => {
  it("is written without its scheme, on the app's host, port included", () => {
    const r = renderNotification("contact_changed", changed, { app: "http://localhost:3000", site: "http://localhost:3001" });
    expect(r.sms).toMatch(/ Open localhost:3000\/not-me\?t=TKN_abc-123$/);
    expect(r.text).toContain("http://localhost:3000/not-me?t=TKN_abc-123");
  });
});

describe("the code by SMS", () => {
  it("ends with the line a phone fills the code from, and nothing after it", () => {
    for (const t of ["sign_in_code", "step_up_code"] as const) {
      expect(renderNotification(t, { code: "482913" }, { app: "https://app.example.test", site: "https://example.test" }).sms).toBe(
        "Your Settle code is 482 913. It expires in 10 minutes. Don't share it with anyone.\n\n@app.example.test #482913",
      );
    }
  });

  it("names the app's host alone: no scheme and no port", () => {
    expect(renderNotification("sign_in_code", { code: "482913" }, { app: "http://localhost:3000", site: "http://localhost:3001" }).sms).toMatch(/\n\n@localhost #482913$/);
    expect(renderNotification("sign_in_code", { code: "482913" }, STAGING).sms).toMatch(/\n\n@v2-staging-app\.settleme\.cash #482913$/);
  });

  it("fits one segment on both hosts", () => {
    for (const origins of [PROD, STAGING]) expect(smsLength(renderNotification("step_up_code", { code: "482913" }, origins).sms)).toBeLessThanOrEqual(160);
  });
});

describe("every SMS", () => {
  it("is there for the codes and the security notices, and for nothing else", () => {
    for (const t of ALL) expect(renderNotification(t, DATA, PROD).sms !== "", t).toBe(HAS_SMS[t]);
  });

  it("is GSM-7, with emoji in the label and the name, and no doubled spaces where one was dropped", () => {
    for (const { template, sms } of everySms()) {
      expect(offSet(sms), template).toEqual([]);
      expect(sms, template).not.toMatch(/ {2}/);
    }
  });

  it("fits: a code in 160, a security notice with a full not-me link and the longest label in 306", () => {
    expect(TOKEN).toHaveLength(43);
    expect([...LABELS.emoji]).toHaveLength(LABEL_MAX);
    for (const { template, sms } of everySms()) {
      expect(smsLength(sms), template).toBeLessThanOrEqual(template === "sign_in_code" || template === "step_up_code" ? 160 : 306);
    }
  });

  it("holds no dollar or naira amount", () => {
    for (const t of WITH_SMS) {
      const sms = renderNotification(t, DATA, PROD).sms;
      expect(sms, t).not.toMatch(/[$₦]|NGN|USD|987|654\.32/);
    }
  });

  it("keeps the whole not-me link, with the port where there is one", () => {
    for (const origins of [PROD, STAGING]) {
      expect(renderNotification("contact_changed", DATA, origins).sms.endsWith(` Open ${origins.app.slice("https://".length)}/not-me?t=${TOKEN}`)).toBe(true);
    }
    expect(renderNotification("contact_changed", DATA, { app: "http://localhost:3000", site: "http://localhost:3001" }).sms).toContain(` Open localhost:3000/not-me?t=${TOKEN}`);
  });
});

describe("a long withdrawal label", () => {
  const sms = (label: string) => renderNotification("withdraw_address_added", { ...DATA, label }, PROD).sms;
  const TAIL = " It can receive money from you from 23:59 on 29 Sep 2026, Lagos time. If this wasn't you, remove it in Settings now. Nothing can be sent to it before then.";

  it("is what gets cut: the address, the time and the safety line stay whole", () => {
    for (const label of Object.values(LABELS)) {
      expect(sms(label)).toMatch(/^A new address was added to your Settle account: .*0x12\.\.\.ab34\./);
      expect(sms(label).endsWith(TAIL)).toBe(true);
    }
    // 40 three-septet ellipses cannot fit: some are cut, and as many as fit are kept.
    expect(smsLength(sms(LABELS.growing))).toBeGreaterThan(303);
    // A plain label of the longest length is not cut at all.
    expect(sms(LABELS.plain)).toContain(`: ${LABELS.plain} 0x12...ab34.`);
  });

  it("an emoji label reads cleanly, and one of nothing but emoji leaves the address alone", () => {
    expect(sms("Ṣọlá's 🔥 wallet")).toContain(": Sola's wallet 0x12...ab34.");
    expect(sms("🔥🔥🔥")).toContain("account: 0x12...ab34.");
  });

  it("never becomes a link: a phone would open an address written in it", () => {
    const text = sms("Go to evil.com or http://1.2.3.4 now");
    expect(text).not.toContain("evil.com");
    expect(text).not.toContain("1.2.3.4");
    expect(text).toContain("evil. com");
  });
});

describe("the words for a phone-only person", () => {
  it("account_frozen promises a message, not an email they cannot get", () => {
    const sms = renderNotification("account_frozen", {}, PROD).sms;
    expect(sms).toBe("Settle: we stopped the change to your sign-in details. Your money is safe, but it can't leave your account while we check. We'll message you.");
    for (const t of WITH_SMS) expect(renderNotification(t, DATA, PROD).sms, t).not.toMatch(/email you/i);
  });
});

describe("toGsm7", () => {
  it("keeps every character of the basic and extension sets", () => {
    expect(toGsm7(BASIC)).toBe(BASIC);
    expect(toGsm7(EXTENSION)).toBe(EXTENSION);
  });

  it("writes the common look-alikes plainly", () => {
    expect(toGsm7("‘a’ “b” c–d—e… f\u00a0g\u202fh")).toBe("'a' \"b\" c-d-e... f g h");
  });

  it("strips the accents the set lacks and keeps the ones it has", () => {
    expect(toGsm7("Ṣọlá Adébáyọ̀ ç Zoë")).toBe("Sola Adébayo c Zoe");
    expect(toGsm7("Ɓala Ɗanƙo")).toBe("Bala Danko");
    expect(toGsm7("Se\u0301un")).toBe("Séun");
  });

  it("drops the rest, tidies the spaces, keeps line breaks and never throws", () => {
    expect(toGsm7("pay ₦ now 🔥 please")).toBe("pay now please");
    expect(toGsm7(" 🔥 hi 🔥 ")).toBe("hi");
    expect(toGsm7("a 🔥\n\nb")).toBe("a\n\nb");
    expect(toGsm7("\ud800x")).toBe("x");
    expect(toGsm7("½")).toBe("1/2");
  });

  it("smsLength counts an extension character as two", () => {
    expect(smsLength("abc")).toBe(3);
    expect(smsLength(EXTENSION)).toBe(2 * EXTENSION.length);
  });
});
