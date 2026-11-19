import {
  PROVIDER_PAYOUT_STATUSES,
  normalizeAddress,
  ngn,
  ok,
  rejected,
  unknown,
  usd,
  type Ngn,
  type ProviderPayoutStatus,
  type Usd,
} from "@settle/contracts";
import type { Db } from "@settle/persistence";
import type { Clock, OfframpManifest, OfframpProvider, OfframpView } from "@settle/ports";
import { createHash } from "node:crypto";
import type { FakeChain } from "./fakeChain.js";
import { FAKE_TRANSFER_NS, centsOf, type FakeTransferRecord } from "./fakeWallet.js";
import { storeFor, type FakeStore } from "./store.js";

export const FAKE_OFFRAMP_MANIFEST: OfframpManifest = {
  provider: "fake",
  corridors: [{ country: "NG", currency: "NGN", minUsd: usd(1_000_000n), maxUsd: usd(10_000_000_000n) }],
  funding: ["deposit_address", "from_account"],
};

export const FAKE_OFFRAMP_RATE = "1416.74";
/** Kobo per USD at FAKE_OFFRAMP_RATE. */
const RATE_KOBO = 141_674n;
const DEPOSIT_TTL_MS = 30 * 60_000;
const QUOTE_TTL_MS = 60_000;
const NS = "offramp";

/** JSON-safe stored form. `status` is a raw string so a test can plant one the port does not know. */
type Stored = {
  payoutId: string;
  amount: string;
  refundAddress: string;
  status: string;
  providerRate: string;
  ngnOut: string;
  depositAddress: string | null;
  depositExpiresAt: string | null;
  feeUsd: string;
  depositTxHash: string | null;
};

export interface FakeOfframp extends OfframpProvider {
  /** Test hook: forces a payout's provider status (no side effects). */
  setStatus(payoutId: string, status: ProviderPayoutStatus): Promise<void>;
  /** Test hook: plants a provider status the port does not recognise; `status` then returns `unknown`. */
  setRawStatus(payoutId: string, raw: string): Promise<void>;
  /** How many payouts exist in any status, including raw ones the port does not recognise. */
  count(): Promise<number>;
  /** Every payout with a recognised status, in initiation order. */
  views(): Promise<Array<{ payoutId: string; view: OfframpView }>>;
}

const fee = (amount: Usd, feeBps: number): Usd => usd((amount * BigInt(feeBps)) / 10_000n);
const koboFor = (amount: Usd, feeBps: number): Ngn => ngn(((amount - fee(amount, feeBps)) * RATE_KOBO) / 1_000_000n);
const isKnown = (s: string): s is ProviderPayoutStatus => (PROVIDER_PAYOUT_STATUSES as readonly string[]).includes(s);

/**
 * Magic amounts, by the cents of the USD amount at initiate: .66 fails after funding and the chain
 * (when supplied) emits a confirmed refund deposit of the full amount to the refund address; .88 drifts
 * ngnOut 1% below the quote. Funding is seen when the fake wallet records a transfer to the
 * deposit address in the shared store: the next status is `processing`, the one after `completed`.
 * Pass the same `store` (or `db`) to the fake wallet and chain.
 */
export function createFakeOfframp(
  opts: { db?: Db; store?: FakeStore; chain?: FakeChain; clock?: Clock } = {},
): FakeOfframp {
  const store = opts.store ?? storeFor(opts.db);
  const now = () => (opts.clock ? opts.clock.now() : new Date());
  const corridor = FAKE_OFFRAMP_MANIFEST.corridors[0];
  const outOfRange = (amount: Usd) =>
    amount <= 0n || !corridor || amount < corridor.minUsd || amount > corridor.maxUsd;

  const toView = (s: Stored): OfframpView | undefined =>
    isKnown(s.status)
      ? {
          status: s.status,
          providerRate: s.providerRate,
          ngnOut: ngn(BigInt(s.ngnOut)),
          deposit:
            s.depositAddress && s.depositExpiresAt
              ? { address: s.depositAddress, amount: usd(BigInt(s.amount)), expiresAt: new Date(s.depositExpiresAt) }
              : null,
          feeUsd: usd(BigInt(s.feeUsd)),
          depositTxHash: s.depositTxHash,
        }
      : undefined;

  const viewOrUnknown = (s: Stored) => {
    const view = toView(s);
    return view ? ok(view) : unknown<OfframpView>(`fake offramp status ${s.status} is not recognised`);
  };

  const setRawStatus = async (payoutId: string, raw: string) => {
    await store.lock(`offramp:${payoutId}`, async () => {
      const s = await store.get<Stored>(NS, payoutId);
      if (!s) throw new Error(`FakeOfframp: unknown payout ${payoutId}`);
      await store.put(NS, payoutId, { ...s, status: raw });
    });
  };

  return {
    manifest: FAKE_OFFRAMP_MANIFEST,

    async quote({ amount, feeBps }) {
      if (outOfRange(amount)) return rejected("AMOUNT_OUT_OF_RANGE", "amount is outside the corridor limits");
      return ok({
        providerRate: FAKE_OFFRAMP_RATE,
        ngnOut: koboFor(amount, feeBps),
        expiresAt: new Date(now().getTime() + QUOTE_TTL_MS),
      });
    },

    async initiate(i) {
      if (outOfRange(i.amount)) return rejected("AMOUNT_OUT_OF_RANGE", "amount is outside the corridor limits");
      const quoted = koboFor(i.amount, i.feeBps);
      const fromAccount = i.funding.mode === "from_account";
      const depositAddress = fromAccount
        ? null
        : normalizeAddress(
            "base",
            `0x${createHash("sha256").update(`fake-deposit:${i.payoutId}`).digest("hex").slice(0, 40)}`,
          );
      const fresh: Stored = {
        payoutId: i.payoutId,
        amount: String(i.amount),
        refundAddress: i.refundAddress,
        status: fromAccount ? "processing" : "awaiting_deposit",
        providerRate: FAKE_OFFRAMP_RATE,
        ngnOut: String(centsOf(i.amount) === 88 ? (quoted * 99n) / 100n : quoted),
        depositAddress,
        depositExpiresAt: depositAddress ? new Date(now().getTime() + DEPOSIT_TTL_MS).toISOString() : null,
        feeUsd: String(fee(i.amount, i.feeBps)),
        depositTxHash: null,
      };
      // The first initiate wins; a repeat returns the stored view.
      return viewOrUnknown(await store.putIfAbsent<Stored>(NS, i.payoutId, fresh));
    },

    async status(payoutId) {
      return store.lock(`offramp:${payoutId}`, async () => {
        const s = await store.get<Stored>(NS, payoutId);
        if (!s) return rejected<OfframpView>("PAYOUT_NOT_FOUND", `no payout ${payoutId}`);
        if (s.status === "awaiting_deposit" && s.depositAddress) {
          const funded = await store.get<FakeTransferRecord>(FAKE_TRANSFER_NS, s.depositAddress);
          if (funded) {
            s.depositTxHash = funded.txHash;
            const refund = centsOf(usd(BigInt(s.amount))) === 66;
            // Refund first: if emit throws, nothing is persisted and the status is still awaiting_deposit,
            // so `failed` never exists without its refund. Once only: after `failed` is stored (same
            // lock) a repeat call never reaches here.
            if (refund && opts.chain) {
              // Confirmed on arrival, like the fake wallet's transfers: nothing else would ever confirm it.
              const t = await opts.chain.emit({ from: s.depositAddress, to: s.refundAddress, amount: usd(BigInt(s.amount)) });
              await opts.chain.confirm(t.txHash, 12);
            }
            s.status = refund ? "failed" : "processing";
            await store.put(NS, payoutId, s);
          }
        } else if (s.status === "processing") {
          s.status = "completed";
          await store.put(NS, payoutId, s);
        }
        return viewOrUnknown(s);
      });
    },

    setStatus: setRawStatus,
    setRawStatus,

    async count() {
      return (await store.list<Stored>(NS)).length;
    },

    async views() {
      const all = await store.list<Stored>(NS);
      return all.flatMap((s) => {
        const view = toView(s);
        return view ? [{ payoutId: s.payoutId, view }] : [];
      });
    },
  };
}
