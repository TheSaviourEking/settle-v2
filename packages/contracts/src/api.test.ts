import { describe, expect, it } from "vitest";
import { CreateIntentBody, CreateLinkBody, NOTE_MAX_CHARS, SendQuoteBody } from "./api.js";

describe("note length on the wire matches what the server keeps", () => {
  const send = (note: string) => SendQuoteBody.safeParse({ username: "tunde", amount: "5000000", note }).success;
  const link = (note: string) => CreateLinkBody.safeParse({ amount: "5000000", note }).success;
  const intent = (note: string) => CreateIntentBody.safeParse({ payerName: "Ada", amount: "5000000", note }).success;

  it("is 80 characters", () => {
    expect(NOTE_MAX_CHARS).toBe(80);
  });

  it("accepts 80 characters and refuses 81, for sends, links and intents", () => {
    for (const parse of [send, link, intent]) {
      expect(parse("a".repeat(80))).toBe(true);
      expect(parse("a".repeat(81))).toBe(false);
    }
  });

  it("counts characters, not UTF-16 units: 80 emoji pass", () => {
    expect(send("🙂".repeat(80))).toBe(true);
    expect(send("🙂".repeat(81))).toBe(false);
  });
});
