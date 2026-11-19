import { usd } from "@settle/contracts";
import { describeOfframpConformance } from "@settle/fakes/conformance";
import type { OfframpProvider } from "@settle/ports";
import { describe, expect, it } from "vitest";
import type { Logger } from "./index.js";
import { CALLBACK, fx, fxJson, json, makeOnSwitch, type Handler } from "./testkit.js";

const REF = "0192f0a0-0000-7000-8000-0000000000aa";
const FEE_TO = `0x${"fe".repeat(20)}`;
const REFUND = `0x${"ab".repeat(20)}`;
const ACCOUNT = "0123456789";

const initiateInput = (over: Partial<Parameters<OfframpProvider["initiate"]>[0]> = {}): Parameters<OfframpProvider["initiate"]>[0] => ({
  payoutId: REF,
  amount: usd(50_000_000n),
  asset: "base:usdc",
  feeBps: 80,
  feeRecipient: FEE_TO,
  refundAddress: REFUND,
  beneficiary: { bankCode: "000013", accountNumber: ACCOUNT, accountName: "ADA OKONKWO" },
  senderName: "Settle",
  narration: "Settle cash-out",
  purpose: "own_account",
  funding: { mode: "deposit_address" },
  ...over,
});

const statusRoute = (file: string): Handler => (url) =>
  url.pathname === "/payment/status" ? json(fx(file)) : json({ success: false, message: "nope" }, 404);

describe("offramp quote", () => {
  it("posts the exact body and maps rate, kobo and expiry", async () => {
    const { offramp, calls } = makeOnSwitch((url) => (url.pathname === "/offramp/quote" ? json(fx("offramp_quote.json")) : json({}, 404)));
    const r = await offramp.quote({ amount: usd(50_000_000n), country: "NG", asset: "base:usdc", feeBps: 80 });
    expect(r).toEqual({ kind: "ok", value: { providerRate: "1416.74", ngnOut: 7_025_370n, expiresAt: new Date("2026-11-19T10:05:00.000Z") } });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.body).toEqual({
      amount: "50",
      country: "NG",
      asset: "base:usdc",
      currency: "NGN",
      channel: "BANK",
      developer_fee: 0.8,
      developer_recipient: FEE_TO,
    });
  });

  it("sends fractional USD as an exact decimal string", async () => {
    const { offramp, calls } = makeOnSwitch(() => json(fx("offramp_quote.json")));
    await offramp.quote({ amount: usd(12_500_000n), country: "NG", asset: "base:usdc", feeBps: 100 });
    expect(calls[0]?.body.amount).toBe("12.5");
    expect(calls[0]?.body.developer_fee).toBe(1);
  });

  it("a destination amount finer than a kobo is unknown, not rounded", async () => {
    const f = fxJson("offramp_quote.json");
    f.data.destination.amount = 70253.705;
    const { offramp } = makeOnSwitch(() => json(f));
    expect((await offramp.quote({ amount: usd(50_000_000n), country: "NG", asset: "base:usdc", feeBps: 80 })).kind).toBe("unknown");
  });

  it("a bad expiry is unknown", async () => {
    const f = fxJson("offramp_quote.json");
    f.data.expiry = "soon";
    const { offramp } = makeOnSwitch(() => json(f));
    expect((await offramp.quote({ amount: usd(50_000_000n), country: "NG", asset: "base:usdc", feeBps: 80 })).kind).toBe("unknown");
  });

  it("an exponent-form rate is unknown", async () => {
    const { offramp } = makeOnSwitch(() => json(fx("offramp_quote.json").replace("1416.74", "1.41674e3")));
    expect((await offramp.quote({ amount: usd(50_000_000n), country: "NG", asset: "base:usdc", feeBps: 80 })).kind).toBe("unknown");
  });

  it("an invalid feeBps is rejected without calling the provider", async () => {
    const { offramp, calls } = makeOnSwitch(() => json({}));
    expect(await offramp.quote({ amount: usd(50_000_000n), country: "NG", asset: "base:usdc", feeBps: 10_001 })).toMatchObject({ kind: "rejected", code: "INVALID_FEE" });
    expect(calls).toHaveLength(0);
  });
});

describe("offramp initiate", () => {
  it("posts the exact body for deposit funding and maps the view", async () => {
    const { offramp, calls } = makeOnSwitch((url) => (url.pathname === "/offramp/initiate" ? json(fx("offramp_initiate.json")) : json({}, 404)));
    const r = await offramp.initiate(initiateInput());
    expect(calls[0]?.body).toEqual({
      reference: REF,
      amount: "50",
      country: "NG",
      asset: "base:usdc",
      currency: "NGN",
      channel: "BANK",
      beneficiary: { holder_type: "INDIVIDUAL", holder_name: "ADA OKONKWO", account_number: ACCOUNT, bank_code: "000013" },
      sender_name: "Settle",
      narration: "Settle cash-out",
      reason: "PERSONAL_TRANSFER",
      refund_address: REFUND,
      callback_url: CALLBACK,
      developer_fee: 0.8,
      developer_recipient: FEE_TO,
    });
    expect(calls[0]?.body).not.toHaveProperty("wallet");
    expect(r).toEqual({
      kind: "ok",
      value: {
        status: "awaiting_deposit",
        providerRate: "1416.74",
        ngnOut: 7_025_370n,
        deposit: { address: "0x9a8b7c6d5e4f30211234567890abcdef12345678", amount: usd(50_000_000n), expiresAt: new Date("2026-11-19T10:30:00.000Z") },
        feeUsd: usd(400_000n),
        depositTxHash: null,
      },
    });
  });

  it("from_account funding sends wallet and returns no deposit", async () => {
    const { offramp, calls } = makeOnSwitch(() => json(fx("offramp_initiate_wallet.json")));
    const r = await offramp.initiate(initiateInput({ funding: { mode: "from_account", providerAccountId: "ad694f4a623ea10a46c5e3e9" } }));
    expect(calls[0]?.body.wallet).toBe("ad694f4a623ea10a46c5e3e9");
    expect(r).toMatchObject({ kind: "ok", value: { status: "processing", deposit: null } });
  });

  const recovering = (initiateBody: unknown, statusRes: () => Response): Handler => (url) =>
    url.pathname === "/offramp/initiate" ? json(initiateBody, 400) : statusRes();

  it("recovers through status for the live DUPLICATE_REQUEST_EXISTS body, the fixture body and any 400 body", async () => {
    const bodies = [
      { success: false, message: "DUPLICATE_REQUEST_EXISTS" },
      fxJson("offramp_duplicate_reference.json"),
      { success: false, message: "something we have never seen" },
    ];
    for (const body of bodies) {
      const { offramp, calls } = makeOnSwitch(recovering(body, () => json(fx("payment_status_processing.json"))));
      const r = await offramp.initiate(initiateInput());
      expect(r).toMatchObject({ kind: "ok", value: { status: "processing", depositTxHash: `0x${"ab".repeat(32)}` } });
      expect(calls.map((c) => c.url.pathname)).toEqual(["/offramp/initiate", "/payment/status"]);
      expect(calls[1]?.url.searchParams.get("reference")).toBe(REF);
    }
  });

  it("a 400 where status says not found is a decline (PAYOUT_DECLINED, not the auth code) with an adapter-owned message", async () => {
    const h = recovering({ success: false, message: "Invalid bank code SENTINEL" }, () => json({ success: false, message: "Payment not found" }, 404));
    const r = await makeOnSwitch(h).offramp.initiate(initiateInput());
    expect(r).toEqual({ kind: "rejected", code: "PAYOUT_DECLINED", message: "provider declined the payout" });
  });

  it("a 400 where the status read times out or fails is unknown", async () => {
    for (const res of [() => json({ success: false, message: "x" }, 502), () => json({ success: false, message: "weird" }, 400)]) {
      const r = await makeOnSwitch(recovering({ success: false, message: "boom" }, res)).offramp.initiate(initiateInput());
      expect(r.kind).toBe("unknown");
    }
    const h: Handler = (url, init) =>
      url.pathname === "/offramp/initiate"
        ? json({ success: false, message: "boom" }, 400)
        : new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "TimeoutError"))));
    expect((await makeOnSwitch(h, { timeoutMs: 20 }).offramp.initiate(initiateInput())).kind).toBe("unknown");
  });

  it("an auth failure on initiate is rejected without a status read", async () => {
    const { offramp, calls } = makeOnSwitch(() => json({ success: false, message: "bad key" }, 401));
    expect(await offramp.initiate(initiateInput())).toMatchObject({ kind: "rejected", code: "PROVIDER_REJECTED" });
    expect(calls).toHaveLength(1);
  });

  it("5xx and transport failure are unknown", async () => {
    expect((await makeOnSwitch(() => json({ success: false, message: "x" }, 503)).offramp.initiate(initiateInput())).kind).toBe("unknown");
    expect((await makeOnSwitch(() => { throw new TypeError("fetch failed"); }).offramp.initiate(initiateInput())).kind).toBe("unknown");
  });

  it("an out-of-corridor amount or a malformed refund address is rejected before any call", async () => {
    const { offramp, calls } = makeOnSwitch(() => json({}));
    expect(await offramp.initiate(initiateInput({ amount: usd(500_000n) }))).toMatchObject({ kind: "rejected", code: "AMOUNT_OUT_OF_RANGE" });
    expect(await offramp.initiate(initiateInput({ refundAddress: "nope" }))).toMatchObject({ kind: "rejected", code: "INVALID_ADDRESS" });
    expect(calls).toHaveLength(0);
  });

  it("provider text (account number in any form, sentinels) never reaches an Outcome or a log line; last4 does", async () => {
    const lines: string[] = [];
    const rec = (m: string, c?: Record<string, unknown>) => void lines.push(JSON.stringify([m, c]));
    const logger: Logger = { info: rec, warn: rec, error: rec };
    const text = `Account ${ACCOUNT} / 0123 456 789 / 0123-4567-89 / 01 23 45 67 89 invalid SENTINEL_TEXT`;
    const h = recovering({ success: false, message: text }, () => json({ success: false, message: `Payment not found ${text}` }, 404));
    const { offramp } = makeOnSwitch(h, { logger });
    const outcomes = [
      await offramp.initiate(initiateInput()),
      await offramp.quote({ amount: usd(50_000_000n), country: "NG", asset: "base:usdc", feeBps: 80 }),
      await offramp.status(REF),
    ];
    const all = JSON.stringify(outcomes) + lines.join("\n");
    for (const needle of [ACCOUNT, "0123 456 789", "0123-4567-89", "01 23 45 67 89", "SENTINEL_TEXT"]) expect(all).not.toContain(needle);
    expect(lines.join("\n")).toContain("6789");
  });

  it("amounts of zero or less are INVALID_AMOUNT without a provider call; quote enforces the corridor", async () => {
    const { offramp, calls } = makeOnSwitch(() => json({}));
    for (const amount of [usd(0n), usd(-1n)]) {
      expect(await offramp.initiate(initiateInput({ amount }))).toMatchObject({ kind: "rejected", code: "INVALID_AMOUNT" });
      expect(await offramp.quote({ amount, country: "NG", asset: "base:usdc", feeBps: 80 })).toMatchObject({ kind: "rejected", code: "INVALID_AMOUNT" });
    }
    for (const amount of [usd(999_999n), usd(100_000_000_001n)]) {
      expect(await offramp.quote({ amount, country: "NG", asset: "base:usdc", feeBps: 80 })).toMatchObject({ kind: "rejected", code: "AMOUNT_OUT_OF_RANGE" });
    }
    expect(calls).toHaveLength(0);
  });
});

describe("offramp status", () => {
  const cases: Array<[string, string]> = [
    ["payment_status_awaiting.json", "awaiting_deposit"],
    ["payment_status_processing.json", "processing"],
    ["payment_status_completed.json", "completed"],
    ["payment_status_failed.json", "failed"],
    ["payment_status_reversed.json", "reversed"],
    ["payment_status_scheduled.json", "scheduled"],
    ["payment_status_blocked.json", "blocked"],
  ];
  for (const [file, expected] of cases) {
    it(`${file} maps to ${expected}`, async () => {
      const { offramp, calls } = makeOnSwitch(statusRoute(file));
      const r = await offramp.status(REF);
      expect(r).toMatchObject({ kind: "ok", value: { status: expected, feeUsd: 400_000n } });
      expect(calls[0]?.url.searchParams.get("reference")).toBe(REF);
    });
  }

  it("SUCCESS completes and CANCELLED fails", async () => {
    for (const [raw, expected] of [["SUCCESS", "completed"], ["CANCELLED", "failed"]] as const) {
      const f = fxJson("payment_status_completed.json");
      f.data.status = raw;
      expect(await makeOnSwitch(() => json(f)).offramp.status(REF)).toMatchObject({ kind: "ok", value: { status: expected } });
    }
  });

  it("reads meta.hash into depositTxHash", async () => {
    const r = await makeOnSwitch(statusRoute("payment_status_completed.json")).offramp.status(REF);
    expect(r).toMatchObject({ kind: "ok", value: { depositTxHash: `0x${"ab".repeat(32)}` } });
  });

  it("an unrecognised status is unknown", async () => {
    expect(await makeOnSwitch(statusRoute("payment_status_weird.json")).offramp.status(REF)).toEqual({
      kind: "unknown",
      evidence: "unrecognised status",
    });
  });

  it("a missing fee is a null feeUsd; a fee finer than a micro-dollar is unknown", async () => {
    const f = fxJson("payment_status_completed.json");
    delete f.data.developer_fee;
    expect(await makeOnSwitch(() => json(f)).offramp.status(REF)).toMatchObject({ kind: "ok", value: { feeUsd: null } });
    const g = fxJson("payment_status_completed.json");
    g.data.developer_fee.amount_usd = 0.0000001;
    expect((await makeOnSwitch(() => json(JSON.stringify(g).replace("1e-7", "0.0000001"))).offramp.status(REF)).kind).toBe("unknown");
  });

  it("only a genuine payment-not-found is PAYOUT_NOT_FOUND", async () => {
    const r = await makeOnSwitch(() => json({ success: false, message: "Payment not found" }, 404)).offramp.status(REF);
    expect(r).toEqual({ kind: "rejected", code: "PAYOUT_NOT_FOUND", message: "no payment with this reference" });
  });

  it("any other non-auth 4xx or an unparseable body is unknown; auth is PROVIDER_REJECTED", async () => {
    expect((await makeOnSwitch(() => json({ success: false, message: "Invalid reference format" }, 400)).offramp.status(REF)).kind).toBe("unknown");
    expect((await makeOnSwitch(() => json("<html>nope</html>", 404)).offramp.status(REF)).kind).toBe("unknown");
    expect(await makeOnSwitch(() => json({ success: false, message: "bad key" }, 401)).offramp.status(REF)).toMatchObject({ kind: "rejected", code: "PROVIDER_REJECTED" });
  });
});

describe("offramp manifest", () => {
  it("declares the NG corridor and both funding modes", () => {
    const { offramp } = makeOnSwitch(() => json({}));
    expect(offramp.manifest).toEqual({
      provider: "onswitch",
      corridors: [{ country: "NG", currency: "NGN", minUsd: usd(1_000_000n), maxUsd: usd(100_000_000_000n) }],
      funding: ["deposit_address", "from_account"],
    });
  });
});

/** A stateful OnSwitch offramp: initiate stores by reference and repeats answer with the duplicate 400. */
function statefulOfframp() {
  const store = new Map<string, any>(); // eslint-disable-line @typescript-eslint/no-explicit-any
  const h: Handler = (url, init) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
    if (url.pathname === "/offramp/quote") {
      // Relative to now, so the suite's "expires in the future" check never depends on the calendar.
      const q = fxJson("offramp_quote.json");
      q.data.expiry = new Date(Date.now() + 300_000).toISOString();
      return json(q);
    }
    if (url.pathname === "/offramp/initiate") {
      if (store.has(body.reference)) return json(fx("offramp_duplicate_reference.json"), 400);
      const f = fxJson("offramp_initiate.json");
      f.data.reference = body.reference;
      store.set(body.reference, f.data);
      return json(f);
    }
    if (url.pathname === "/payment/status") {
      const p = store.get(url.searchParams.get("reference") ?? "");
      return p ? json({ success: true, message: "ok", data: p }) : json({ success: false, message: "Payment not found" }, 404);
    }
    return json({ success: false, message: "nope" }, 404);
  };
  return { h, store };
}

{
  const s = statefulOfframp();
  const os = makeOnSwitch(s.h);
  describeOfframpConformance("onswitch (stateful fixtures)", () => os.offramp, {
    paymentCount: async () => s.store.size,
    setUnrecognisedStatus: async (id) => {
      s.store.get(id).status = "QUARANTINED";
    },
  });
}
