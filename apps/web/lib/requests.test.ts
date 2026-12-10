import { describe, expect, it } from "vitest";
import { expiresAtFor, forYouPayHref, requestChip, requestWho, microsToInput } from "./requests";

describe("requestChip", () => {
  it("names the status in the designed words; closed shows like expired", () => {
    expect(requestChip("waiting")).toBe("Waiting");
    expect(requestChip("paid")).toBe("Paid");
    expect(requestChip("expired")).toBe("Expired");
    expect(requestChip("closed")).toBe("Expired");
  });
});

describe("requestWho", () => {
  it("is the person's name, or Anyone for a link request", () => {
    expect(requestWho({ username: "tunde", displayName: "Tunde Bakare" })).toBe("Tunde Bakare");
    expect(requestWho(null)).toBe("Anyone");
  });
});

describe("expiresAtFor", () => {
  const now = Date.parse("2026-11-20T10:00:00Z");
  it("is that many days on, or nothing for No limit", () => {
    expect(expiresAtFor(1, now)).toBe("2026-11-21T10:00:00.000Z");
    expect(expiresAtFor(7, now)).toBe("2026-11-27T10:00:00.000Z");
    expect(expiresAtFor(0, now)).toBeUndefined();
  });
});

describe("microsToInput", () => {
  it("is the amount a person would type, whole cents, no float", () => {
    expect(microsToInput("25000000")).toBe("25");
    expect(microsToInput("25500000")).toBe("25.50");
    expect(microsToInput("1234560000")).toBe("1234.56");
    expect(microsToInput("500000")).toBe("0.50");
  });
});

describe("forYouPayHref", () => {
  it("goes to Send with who, how much, what for and which request", () => {
    expect(forYouPayHref({ id: "abc", from: { username: "tunde", displayName: "Tunde" }, amount: "25000000", note: "Prints & more" })).toBe(
      "/send?to=tunde&amount=25&note=Prints%20%26%20more&request=abc",
    );
  });
  it("leaves the note out when there is none", () => {
    expect(forYouPayHref({ id: "abc", from: { username: "tunde", displayName: "Tunde" }, amount: "25000000", note: null })).toBe("/send?to=tunde&amount=25&request=abc");
  });
});
