import { usd } from "@settle/contracts";
import { describe, expect, it } from "vitest";
import { API_KEY, fx, json, makeOnSwitch, type Handler } from "./testkit.js";

const TO = `0x${"9a".repeat(20)}`;
const input = { providerAccountId: "ad694f4a623ea10a46c5e3e9", to: TO, asset: "base:usdc", amount: usd(50_000_000n) } as const;
// from docs, verify on staging
const okRoute: Handler = (url) => (url.pathname === "/wallet/fee" ? json(fx("wallet-fee.json")) : json({ success: false, message: "nope" }, 404));

describe("wallet estimateFee", () => {
  it("posts wallet_id, amount and asset, and 0.18316 parses to 183160 micro-dollars", async () => {
    const { wallet, calls } = makeOnSwitch(okRoute);
    const r = await wallet.estimateFee(input);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.url.pathname).toBe("/wallet/fee");
    expect(calls[0]?.body).toEqual({ wallet_id: input.providerAccountId, amount: "50", asset: "base:usdc" });
    expect(r).toEqual({ kind: "ok", value: usd(183_160n) });
  });

  it("a fee with more than 6 decimals is unknown", async () => {
    const f = fx("wallet-fee.json").replace('"estimated_fee": 0.18316', '"estimated_fee": 0.1831605');
    expect((await makeOnSwitch(() => json(f)).wallet.estimateFee(input)).kind).toBe("unknown");
  });

  it("a missing, negative or non-numeric fee is unknown", async () => {
    for (const fee of ["null", "-0.1", '"abc"', "1e-7"]) {
      const f = fx("wallet-fee.json").replace('"estimated_fee": 0.18316', `"estimated_fee": ${fee}`);
      expect({ fee, kind: (await makeOnSwitch(() => json(f)).wallet.estimateFee(input)).kind }).toEqual({ fee, kind: "unknown" });
    }
    const g = JSON.parse(fx("wallet-fee.json"));
    delete g.data.estimated_fee;
    expect((await makeOnSwitch(() => json(g)).wallet.estimateFee(input)).kind).toBe("unknown");
  });

  it("a 400 is FEE_UNAVAILABLE and the provider's text does not cross the port", async () => {
    const r = await makeOnSwitch(() => json({ success: false, message: `SENTINEL_TEXT ${API_KEY}` }, 400)).wallet.estimateFee(input);
    expect(r).toEqual({ kind: "rejected", code: "FEE_UNAVAILABLE", message: "network fee is not available for this amount" });
    expect(JSON.stringify(r)).not.toContain("SENTINEL_TEXT");
  });

  it("a 500 or timeout is unknown", async () => {
    const hang: Handler = (_u, init) =>
      new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "TimeoutError"))));
    expect((await makeOnSwitch(hang, { timeoutMs: 20 }).wallet.estimateFee(input)).kind).toBe("unknown");
    for (const s of [500, 503]) {
      const r = await makeOnSwitch(() => json({ success: false, message: "SENTINEL_TEXT" }, s)).wallet.estimateFee(input);
      expect(r).toEqual({ kind: "unknown", evidence: "provider unavailable" });
    }
  });

  it("other 4xx statuses and a 2xx refusal are unknown, not FEE_UNAVAILABLE", async () => {
    for (const [s, body] of [[404, { success: false, message: "x" }], [401, { success: false, message: "x" }], [200, { success: false, message: "x" }]] as const) {
      expect({ s, kind: (await makeOnSwitch(() => json(body, s)).wallet.estimateFee(input)).kind }).toEqual({ s, kind: "unknown" });
    }
  });

  it("an amount of zero or less is rejected before any call", async () => {
    const { wallet, calls } = makeOnSwitch(okRoute);
    expect(await wallet.estimateFee({ ...input, amount: usd(0n) })).toMatchObject({ kind: "rejected", code: "INVALID_AMOUNT" });
    expect(calls).toHaveLength(0);
  });
});
