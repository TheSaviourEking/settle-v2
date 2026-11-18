import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { alchemyWebhookToHints, verifyAlchemyWebhook } from "./index.js";

const KEY = "test-signing-key-not-real";
const fx = (n: string): string => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8");
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const sign = (body: string, key = KEY): string => createHmac("sha256", key).update(body).digest("hex");

describe("verifyAlchemyWebhook", () => {
  const body = fx("address_activity.json");
  const sig = sign(body);

  it("accepts the hex HMAC-SHA256 of the raw bytes", () => {
    expect(verifyAlchemyWebhook(bytes(body), sig, KEY)).toBe(true);
    expect(verifyAlchemyWebhook(bytes(body), sig.toUpperCase(), KEY)).toBe(true);
  });

  it("re-serialised body fails signature", () => {
    const reserialised = JSON.stringify(JSON.parse(body));
    expect(reserialised).not.toBe(body);
    expect(verifyAlchemyWebhook(bytes(reserialised), sig, KEY)).toBe(false);
  });

  it("rejects missing, malformed, wrong-key and empty-key input", () => {
    expect(verifyAlchemyWebhook(bytes(body), undefined, KEY)).toBe(false);
    expect(verifyAlchemyWebhook(bytes(body), "", KEY)).toBe(false);
    expect(verifyAlchemyWebhook(bytes(body), "zz".repeat(32), KEY)).toBe(false);
    expect(verifyAlchemyWebhook(bytes(body), sig.slice(2), KEY)).toBe(false);
    expect(verifyAlchemyWebhook(bytes(body), "0".repeat(64), KEY)).toBe(false);
    expect(verifyAlchemyWebhook(bytes(body), sig, "other-key")).toBe(false);
    expect(verifyAlchemyWebhook(bytes(body), sign(body, ""), "")).toBe(false);
  });
});

describe("alchemyWebhookToHints", () => {
  it("one hint per tx hash, lowercased, in first-seen order", () => {
    const hints = alchemyWebhookToHints(bytes(fx("address_activity.json")));
    expect(hints).toEqual([
      { kind: "deposit", chain: "base", txHash: `0x${"a".repeat(63)}1` },
      { kind: "deposit", chain: "base", txHash: `0x${"b".repeat(63)}2` },
    ]);
  });

  it("other networks give no hints", () => {
    expect(alchemyWebhookToHints(bytes(fx("address_activity_eth.json")))).toEqual([]);
  });

  it("anything unrecognised gives no hints", () => {
    const base = JSON.parse(fx("address_activity.json"));
    const cases = [
      "not json",
      "{}",
      "[]",
      JSON.stringify({ ...base, type: "MINED_TRANSACTION" }),
      JSON.stringify({ ...base, event: { network: "BASE_MAINNET", activity: [{ hash: "0x12" }, { hash: 5 }] } }),
    ];
    for (const c of cases) expect(alchemyWebhookToHints(bytes(c))).toEqual([]);
    expect(alchemyWebhookToHints(new Uint8Array([0xff, 0xfe]))).toEqual([]);
  });
});
