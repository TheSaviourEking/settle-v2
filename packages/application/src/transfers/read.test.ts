import { newId, TRANSFER_STATES, usd, type TransferState } from "@settle/contracts";
import { useTestDb } from "@settle/persistence/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { getTransfer, shortAddress, transferStatus } from "./read.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-11-19T10:00:00Z");
const BOB_ADDR = "0xb0b0000000000000000000000000000000000b0b";
const EXT_ADDR = "0x12cdef0000000000000000000000000000aaab34";

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada'), (${BOB}, 'bob', 'Bob Okafor')`;
});

/** A transfer as confirm writes it, then moved (by the owner) to `state` with chain details filled in. */
async function transfer(
  state: TransferState,
  over: { kind?: "send" | "withdraw"; actualFee?: bigint | null; completedAt?: Date | null; serial?: string; note?: string | null } = {},
) {
  const kind = over.kind ?? "send";
  const quoteId = newId();
  const id = newId();
  const serial = over.serial ?? `STL-ABCD-${String(Math.floor(Math.random() * 10000)).padStart(4, "0")}`;
  const recipient = kind === "send" ? BOB : null;
  const addressId = kind === "withdraw" ? newId() : null;
  const to = kind === "send" ? BOB_ADDR : EXT_ADDR;
  await t.uow.run(async (r) => {
    if (addressId) {
      await r.withdrawAddresses.insertPending({ id: addressId, userId: ADA, chain: "base", address: EXT_ADDR, label: "Cold store", screenedAt: NOW, createdAt: NOW });
      await r.withdrawAddresses.activate(ADA, addressId, NOW, NOW);
    }
    await r.transfers.insertQuote({
      id: quoteId, userId: ADA, kind, recipientUserId: recipient, withdrawAddressId: addressId, toAddress: to, amountUsd: usd(50_000_000n),
      bufferUsd: usd(100_000n), estimateUsd: usd(50_000n), linkId: null, note: over.note ?? null, riskVersion: 1, limitsVersion: 1, flagsVersion: 1,
      expiresAt: new Date(NOW.getTime() + 60_000), createdAt: NOW,
    });
    await r.transfers.insert({
      id, userId: ADA, serial, quoteId, kind, recipientUserId: recipient, withdrawAddressId: addressId, toAddress: to, amountUsd: usd(50_000_000n),
      bufferUsd: usd(100_000n), linkId: null, note: over.note ?? null, createdAt: NOW,
    });
  });
  await t.owner`update transfers set state = ${state}, tx_hash = ${`0x${id.replace(/-/g, "").padEnd(64, "f")}`}, provider_ref = 'ref_secret',
    actual_fee_usd = ${over.actualFee === undefined || over.actualFee === null ? null : over.actualFee.toString()}, failure_reason = 'provider said no', completed_at = ${over.completedAt ?? null} where id = ${id}`;
  return { id, serial };
}

describe("transferStatus", () => {
  it("maps every state per D15", () => {
    const want: Record<TransferState, string> = {
      reserved: "on_its_way",
      sending: "on_its_way",
      sent: "on_its_way",
      completed: "arrived",
      send_unknown: "checking",
      send_unseen: "checking",
      needs_review: "checking",
      failed: "back_in_balance",
    };
    for (const s of TRANSFER_STATES) expect(transferStatus(s)).toBe(want[s]);
  });
});

describe("shortAddress", () => {
  it("keeps 0x, two characters and the last four", () => {
    expect(shortAddress(EXT_ADDR)).toBe("0x12…ab34");
  });
});

describe("getTransfer", () => {
  it("a completed send: charged is the measured fee, capped at the buffer; by id or serial (any case)", async () => {
    const done = new Date(NOW.getTime() + 75_000);
    const x = await transfer("completed", { actualFee: 60_000n, completedAt: done, serial: "STL-4Q7K-2291", note: "Lunch" });
    const byId = await getTransfer({ uow: t.uow }, ADA, x.id);
    expect(byId).toEqual({
      kind: "ok",
      value: {
        id: x.id,
        serial: "STL-4Q7K-2291",
        kind: "send",
        status: "arrived",
        amount: usd(50_000_000n),
        networkCost: usd(100_000n),
        charged: usd(60_000n),
        total: usd(50_060_000n),
        recipient: { username: "bob", displayName: "Bob Okafor" },
        note: "Lunch",
        createdAt: NOW,
        completedAt: done,
      },
    });
    expect(await getTransfer({ uow: t.uow }, ADA, " stl-4q7k-2291 ")).toEqual(byId);
    const over = await transfer("completed", { actualFee: 250_000n, completedAt: done });
    const capped = await getTransfer({ uow: t.uow }, ADA, over.id);
    if (capped.kind !== "ok") throw new Error(JSON.stringify(capped));
    expect(capped.value.charged).toBe(usd(100_000n));
    expect(capped.value.total).toBe(usd(50_100_000n));
  });

  it("while pending, nothing is charged yet and the total carries the whole buffer; a failed transfer charged nothing", async () => {
    const pending = await getTransfer({ uow: t.uow }, ADA, (await transfer("sending")).id);
    if (pending.kind !== "ok") throw new Error(JSON.stringify(pending));
    expect(pending.value).toMatchObject({ status: "on_its_way", charged: null, total: usd(50_100_000n), completedAt: null });
    const failed = await getTransfer({ uow: t.uow }, ADA, (await transfer("failed")).id);
    if (failed.kind !== "ok") throw new Error(JSON.stringify(failed));
    expect(failed.value).toMatchObject({ status: "back_in_balance", charged: usd(0n), amount: usd(50_000_000n), total: usd(0n) });
    const unseen = await getTransfer({ uow: t.uow }, ADA, (await transfer("send_unseen")).id);
    expect(unseen.kind === "ok" && unseen.value.status).toBe("checking");
  });

  it("a withdrawal shows a shortened address and a label, never the full address", async () => {
    const x = await transfer("sent", { kind: "withdraw" });
    const r = await getTransfer({ uow: t.uow }, ADA, x.id);
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    expect(r.value.kind).toBe("withdraw");
    expect(r.value.recipient).toEqual({ address: "0x12…ab34", label: "Cold store" });
  });

  it("asked for one kind, a transfer of the other kind is NOT_FOUND", async () => {
    const w = await transfer("sent", { kind: "withdraw" });
    expect(await getTransfer({ uow: t.uow }, ADA, w.id, "send")).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
    expect(await getTransfer({ uow: t.uow }, ADA, w.serial, "send")).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
    expect((await getTransfer({ uow: t.uow }, ADA, w.id, "withdraw")).kind).toBe("ok");
    const s = await transfer("sent", { kind: "send" });
    expect(await getTransfer({ uow: t.uow }, ADA, s.id, "withdraw")).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
    expect((await getTransfer({ uow: t.uow }, ADA, s.serial, "send")).kind).toBe("ok");
  });

  it("never returns the full address, tx hash, provider ref or failure detail", async () => {
    for (const kind of ["send", "withdraw"] as const) {
      const x = await transfer("completed", { kind, actualFee: 60_000n, completedAt: NOW });
      const r = await getTransfer({ uow: t.uow }, ADA, x.id);
      const text = JSON.stringify(r, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
      expect(text).not.toMatch(/0x[0-9a-f]{40}/i);
      expect(text).not.toContain(x.id.replace(/-/g, ""));
      expect(text).not.toContain("ref_secret");
      expect(text).not.toContain("provider said no");
    }
  });

  it("another user's transfer, an unknown id and garbage are NOT_FOUND", async () => {
    const x = await transfer("reserved");
    expect((await getTransfer({ uow: t.uow }, BOB, x.id)).kind).toBe("rejected");
    expect((await getTransfer({ uow: t.uow }, BOB, x.serial)).kind).toBe("rejected");
    expect(await getTransfer({ uow: t.uow }, ADA, newId())).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
    expect(await getTransfer({ uow: t.uow }, ADA, "nonsense")).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
  });
});
