import { usd } from "@settle/contracts";
import { describeWalletProviderConformance } from "@settle/fakes/conformance";
import { describe, expect, it } from "vitest";
import { API_KEY, fx, json, makeOnSwitch, type Handler } from "./testkit.js";

const TO = `0x${"9a".repeat(20)}`;
const input = { providerAccountId: "ad694f4a623ea10a46c5e3e9", to: TO, asset: "base:usdc", amount: usd(50_000_000n) } as const;
const okRoute: Handler = (url) => (url.pathname === "/wallet/transfer" ? json(fx("wallet_transfer.json")) : json({ success: false, message: "nope" }, 404));

describe("wallet transfer", () => {
  it("posts the exact body and maps reference, hash and fee", async () => {
    const { wallet, calls } = makeOnSwitch(okRoute);
    const r = await wallet.transfer(input);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.body).toEqual({ wallet_id: input.providerAccountId, asset: "base:usdc", recipient: TO, amount: "50" });
    expect(r).toEqual({ kind: "ok", value: { providerRef: "sw_tr_01JD8N4Q2K", txHash: `0x${"cd".repeat(32)}`, feeUsd: usd(50_000n) } });
  });

  it("is declared not retry-safe", () => {
    expect(makeOnSwitch(okRoute).wallet.manifest.transferRetrySafe).toBe(false);
  });

  it("a timeout is unknown and fetch was called exactly once", async () => {
    const h: Handler = (_u, init) =>
      new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "TimeoutError"))));
    const { wallet, calls } = makeOnSwitch(h, { timeoutMs: 20 });
    expect((await wallet.transfer(input)).kind).toBe("unknown");
    expect(calls).toHaveLength(1);
  });

  it("a transport failure and 5xx, 408 and 429 are each unknown after exactly one call", async () => {
    const cases: Handler[] = [
      () => { throw new TypeError("fetch failed"); },
      ...[500, 502, 503, 408, 429].map((s): Handler => () => json({ success: false, message: "x" }, s)),
    ];
    for (const h of cases) {
      const { wallet, calls } = makeOnSwitch(h);
      expect((await wallet.transfer(input)).kind).toBe("unknown");
      expect(calls).toHaveLength(1);
    }
  });

  it("a 4xx refusal envelope is rejected after one call, without echoing the key", async () => {
    const { wallet, calls } = makeOnSwitch(() => json({ success: false, message: `bad ${API_KEY}` }, 400));
    const r = await wallet.transfer(input);
    expect(r).toMatchObject({ kind: "rejected", code: "TRANSFER_REFUSED" });
    expect(JSON.stringify(r)).not.toContain(API_KEY);
    expect(calls).toHaveLength(1);
  });

  it("an ambiguous refusal is unknown, never rejected: the chain decides whether money moved", async () => {
    const cases: Array<[string, Handler]> = [
      ["2xx with success:false", () => json({ success: false, message: "x" }, 200)],
      ["4xx with a non-JSON body", () => new Response("<html>bad gateway</html>", { status: 400 })],
      ["4xx with a body that is not the envelope", () => json([1, 2, 3], 422)],
      ["4xx whose envelope does not say success:false", () => json({ message: "x" }, 400)],
      ["401: our credentials were refused", () => json({ success: false, message: "x" }, 401)],
      ["403: our credentials were refused", () => json({ success: false, message: "x" }, 403)],
    ];
    for (const [name, h] of cases) {
      const { wallet, calls } = makeOnSwitch(h);
      expect({ name, kind: (await wallet.transfer(input)).kind }).toEqual({ name, kind: "unknown" });
      expect(calls).toHaveLength(1);
    }
  });

  it("a malformed recipient is rejected before any call", async () => {
    const { wallet, calls } = makeOnSwitch(okRoute);
    expect(await wallet.transfer({ ...input, to: "nope" })).toMatchObject({ kind: "rejected", code: "INVALID_ADDRESS" });
    expect(calls).toHaveLength(0);
  });

  it("a 2xx whose status is not processing or a documented success is unknown", async () => {
    for (const status of ["failed", "pending_review", ""]) {
      const f = JSON.parse(fx("wallet_transfer.json"));
      f.data.status = status;
      expect((await makeOnSwitch(() => json(f)).wallet.transfer(input)).kind).toBe("unknown");
    }
    const f = JSON.parse(fx("wallet_transfer.json"));
    delete f.data.status;
    expect((await makeOnSwitch(() => json(f)).wallet.transfer(input)).kind).toBe("unknown");
    const g = JSON.parse(fx("wallet_transfer.json"));
    g.data.status = "completed";
    expect((await makeOnSwitch(() => json(g)).wallet.transfer(input)).kind).toBe("ok");
  });

  it("amounts of zero or less are INVALID_AMOUNT without a provider call", async () => {
    const { wallet, calls } = makeOnSwitch(okRoute);
    for (const amount of [usd(0n), usd(-1n)]) {
      expect(await wallet.transfer({ ...input, amount })).toMatchObject({ kind: "rejected", code: "INVALID_AMOUNT" });
    }
    expect(calls).toHaveLength(0);
  });

  it("provider text never crosses the port; outcomes carry adapter-owned messages", async () => {
    const rej = await makeOnSwitch(() => json({ success: false, message: "SENTINEL_TEXT" }, 400)).wallet.transfer(input);
    const unk = await makeOnSwitch(() => json({ success: false, message: "SENTINEL_TEXT" }, 503)).wallet.transfer(input);
    expect(JSON.stringify([rej, unk])).not.toContain("SENTINEL_TEXT");
    expect(rej).toEqual({ kind: "rejected", code: "TRANSFER_REFUSED", message: "provider refused the transfer" });
    expect(unk).toEqual({ kind: "unknown", evidence: "provider unavailable" });
  });

  it("a success with neither reference nor hash is unknown, never ok", async () => {
    const f = JSON.parse(fx("wallet_transfer.json"));
    delete f.data.reference;
    delete f.data.transaction_hash;
    expect((await makeOnSwitch(() => json(f)).wallet.transfer(input)).kind).toBe("unknown");
  });

  it("a fee that is not an exact micro-dollar value is unknown", async () => {
    const f = fx("wallet_transfer.json").replace('"amount": 0.05,', '"amount": 0.0000005,');
    expect((await makeOnSwitch(() => json(f)).wallet.transfer(input)).kind).toBe("unknown");
  });

  it("a missing fee is a null feeUsd", async () => {
    const f = JSON.parse(fx("wallet_transfer.json"));
    delete f.data.fee;
    expect(await makeOnSwitch(() => json(f)).wallet.transfer(input)).toMatchObject({ kind: "ok", value: { feeUsd: null } });
  });
});

describeWalletProviderConformance("onswitch transfer (fixtures)", () => {
  const h: Handler = (url, init) => {
    if (url.pathname === "/wallets") return json({ success: true, message: "ok", data: { data: [] } });
    if (url.pathname === "/wallet/create") return json(JSON.parse(fx("wallet_create.json")));
    if (/^\/wallet\/[^/]+\/balance$/.test(url.pathname)) return json(fx("balance.json"));
    if (url.pathname === "/wallet/transfer") return json(fx("wallet_transfer.json"));
    if (url.pathname === "/wallet/fee") return json(fx("wallet-fee.json"));
    void init;
    return json({ success: false, message: "nope" }, 404);
  };
  return makeOnSwitch(h).wallet;
});
