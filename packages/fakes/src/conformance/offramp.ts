import { usd, type Usd } from "@settle/contracts";
import type { OfframpProvider } from "@settle/ports";
import { describe, expect, it } from "vitest";

export interface OfframpControls {
  /** How many distinct payments the provider holds. */
  paymentCount(): Promise<number>;
  /** Makes the provider report a status this system does not recognise for an existing payout. */
  setUnrecognisedStatus(payoutId: string): Promise<void>;
}

const AMOUNT: Usd = usd(25_000_000n);

const initiateInput = (payoutId: string) =>
  ({
    payoutId,
    amount: AMOUNT,
    asset: "base:usdc",
    feeBps: 100,
    feeRecipient: `0x${"fe".repeat(20)}`,
    refundAddress: `0x${"ab".repeat(20)}`,
    beneficiary: { bankCode: "058", accountNumber: "0123456789", accountName: "ADA OKONKWO" },
    senderName: "Settle",
    narration: "Settle cash-out",
    purpose: "own_account",
    funding: { mode: "deposit_address" },
  }) as const;

export function describeOfframpConformance(
  name: string,
  make: () => OfframpProvider | Promise<OfframpProvider>,
  controls: OfframpControls,
): void {
  describe(`OfframpProvider conformance: ${name}`, () => {
    it("manifest declares a provider, a corridor and a funding mode", async () => {
      const p = await make();
      expect(p.manifest.provider).toMatch(/\S/);
      expect(p.manifest.corridors.length).toBeGreaterThan(0);
      expect(p.manifest.funding.length).toBeGreaterThan(0);
    });

    it("quote returns a rate, positive kobo and a future expiry", async () => {
      const p = await make();
      const r = await p.quote({ amount: AMOUNT, country: "NG", asset: "base:usdc", feeBps: 100 });
      expect(r.kind).toBe("ok");
      if (r.kind !== "ok") return;
      expect(r.value.providerRate).toMatch(/^\d+(\.\d+)?$/);
      expect(r.value.ngnOut).toBeGreaterThan(0n);
      expect(r.value.expiresAt.getTime()).toBeGreaterThan(Date.now() - 1000);
    });

    it("initiate twice with the same payoutId gives one payment and the same view", async () => {
      const p = await make();
      const before = await controls.paymentCount();
      const id = `payout-${Math.random()}`;
      const a = await p.initiate(initiateInput(id));
      const b = await p.initiate(initiateInput(id));
      expect(a.kind).toBe("ok");
      expect(b).toEqual(a);
      expect(await controls.paymentCount()).toBe(before + 1);
    });

    it("status of an initiated payout returns its view", async () => {
      const p = await make();
      const id = `payout-${Math.random()}`;
      const a = await p.initiate(initiateInput(id));
      const s = await p.status(id);
      expect(s.kind).toBe("ok");
      if (a.kind !== "ok" || s.kind !== "ok") return;
      expect(s.value.ngnOut).toBe(a.value.ngnOut);
      expect(s.value.providerRate).toBe(a.value.providerRate);
    });

    it("status of an unknown payout id is rejected", async () => {
      const p = await make();
      expect((await p.status(`nope-${Math.random()}`)).kind).toBe("rejected");
    });

    it("an unrecognised provider status is unknown, never a view", async () => {
      const p = await make();
      const id = `payout-${Math.random()}`;
      expect((await p.initiate(initiateInput(id))).kind).toBe("ok");
      await controls.setUnrecognisedStatus(id);
      expect((await p.status(id)).kind).toBe("unknown");
    });
  });
}
