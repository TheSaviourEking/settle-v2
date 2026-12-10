import { newId, parseUsd, usd, type Usd } from "@settle/contracts";
import { depositEntry, holder, transferReserveEntry, userAvailable, userReserved } from "@settle/domain";
import type { FixedClock } from "@settle/fakes";
import type { OutboxMessage } from "@settle/persistence";
import type { TransferRecord } from "@settle/ports";
import { randomBytes } from "node:crypto";
import type { Harness } from "./harness.js";
import { registerSeededWallet, type PayoutFakes } from "./payouts.js";

/** The network cost confirm reserves on top of the amount with the fake's $0.05 estimate (the $0.10 minimum). */
export const SEND_BUFFER: Usd = parseUsd("0.10");

export type SeededSend = {
  transferId: string;
  serial: string;
  senderId: string;
  recipientId: string;
  senderAddress: string;
  recipientAddress: string;
  recipientEmail: string;
  amount: Usd;
};

async function seedPerson(h: Harness, fakes: PayoutFakes, now: Date, displayName: string, credit: Usd) {
  const userId = newId();
  const address = `0x${randomBytes(20).toString("hex")}`;
  const providerAccountId = `fake-acct-${randomBytes(4).toString("hex")}`;
  const email = `p.${randomBytes(4).toString("hex")}@example.com`;
  await registerSeededWallet(fakes, providerAccountId, address);
  await h.deps().uow.run(async (r) => {
    await r.accounts.insertUser({ id: userId, username: `u${randomBytes(4).toString("hex")}`, displayName, now });
    await r.accounts.insertContact({ userId, contact: { kind: "email", value: email } });
    await r.accounts.insertWallet({ userId, provider: "fake", providerAccountId, addresses: [{ chain: "base", address }], now });
    await r.accounts.setWalletStatus(userId, "ready");
    await r.ledger.ensureAccount(holder("fake", providerAccountId, "USDC"), "holder");
    await r.ledger.ensureAccount(userAvailable(userId), "user_available");
    await r.ledger.ensureAccount(userReserved(userId), "user_reserved");
    if (credit > 0n) {
      await r.ledger.post(
        depositEntry({ userId, provider: "fake", providerAccountId, asset: "USDC", chain: "base", txHash: `0x${randomBytes(32).toString("hex")}`, logIndex: 0, amount: credit }),
      );
    }
  });
  return { userId, address: address.toLowerCase(), email };
}

/**
 * Ada Okafor ($100) and a recipient with ready wallets, and a send of `amount` from Ada in `reserved` with its
 * reserve posted and `transfer.send` enqueued, exactly as confirm leaves it.
 */
export async function seedSend(h: Harness, clock: FixedClock, fakes: PayoutFakes, opts: { amount: string; note?: string }): Promise<SeededSend> {
  const now = clock.now();
  const sender = await seedPerson(h, fakes, now, "Ada Okafor", parseUsd("100"));
  const recipient = await seedPerson(h, fakes, now, "Tunde Bakare", usd(0n));
  const amount = parseUsd(opts.amount);
  const transferId = newId();
  const quoteId = newId();
  const serial = `STL-${randomBytes(2).toString("hex").toUpperCase()}-${String(randomBytes(2).readUInt16BE() % 10_000).padStart(4, "0")}`;
  await h.deps().uow.run(async (r) => {
    const common = {
      userId: sender.userId,
      kind: "send" as const,
      recipientUserId: recipient.userId,
      withdrawAddressId: null,
      toAddress: recipient.address,
      amountUsd: amount,
      bufferUsd: SEND_BUFFER,
      linkId: null,
      note: opts.note ?? null,
    };
    await r.transfers.insertQuote({ ...common, id: quoteId, estimateUsd: usd(50_000n), riskVersion: 1, limitsVersion: 1, flagsVersion: 1, expiresAt: new Date(now.getTime() + 60_000), createdAt: now });
    if (!(await r.transfers.insert({ ...common, id: transferId, serial, quoteId, createdAt: now }))) throw new Error("serial collision");
    await r.ledger.post(transferReserveEntry({ transferId, userId: sender.userId, amount, buffer: SEND_BUFFER }));
    // Due now by the database's clock (the claim's), whatever the test clock says.
    await r.outbox.enqueue({ topic: "transfer.send", key: transferId, payload: { transferId } });
  });
  return {
    transferId,
    serial,
    senderId: sender.userId,
    recipientId: recipient.userId,
    senderAddress: sender.address,
    recipientAddress: recipient.address,
    recipientEmail: recipient.email,
    amount,
  };
}

export async function transfer(h: Harness, id: string): Promise<TransferRecord> {
  const x = await h.deps().uow.run((r) => r.transfers.get(id));
  if (!x) throw new Error(`no transfer ${id}`);
  return x;
}

export const transferMsg = (transferId: unknown): OutboxMessage => ({ id: newId(), topic: "transfer.send", key: String(transferId), payload: { transferId }, attempts: 0 });
