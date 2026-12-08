import { usd } from "@settle/contracts";
import { depositEntry } from "@settle/domain";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDb } from "../test/index.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const LINK = "0192f0a0-0000-7000-8000-0000000000a1";

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada'), (${BOB}, 'bob', 'Bob')`;
});

async function dbError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const cause = (e as { cause?: { message?: string } }).cause;
    return cause?.message ?? (e as Error).message;
  }
  throw new Error("expected the database to refuse");
}

describe("requests at rest", () => {
  it("a request needs an amount and cannot be to yourself", async () => {
    expect(await dbError(t.owner`insert into payment_links (id, user_id, slug, amount, requested_from) values (${LINK}, ${ADA}, 'aaaaaaaa', null, ${BOB})`)).toMatch(/request_has_amount/);
    expect(await dbError(t.owner`insert into payment_links (id, user_id, slug, amount, requested_from) values (${LINK}, ${ADA}, 'aaaaaaaa', 5000000, ${ADA})`)).toMatch(/request_not_self/);
  });

  it("the app role can set dismissed_at but not who a request is for", async () => {
    await t.owner`insert into payment_links (id, user_id, slug, amount, requested_from) values (${LINK}, ${ADA}, 'aaaaaaaa', 5000000, ${BOB})`;
    await t.db.$client`update payment_links set dismissed_at = now() where id = ${LINK}`;
    await expect(t.db.$client`update payment_links set requested_from = null where id = ${LINK}`).rejects.toThrow(/permission denied/);
  });

  it("the app role can switch the privacy flags but not other user columns", async () => {
    await t.db.$client`update users set show_member_since = false, show_payments_received = false where id = ${ADA}`;
    await expect(t.db.$client`update users set username = 'x' where id = ${ADA}`).rejects.toThrow(/permission denied/);
  });

  it("dismissRequest works only for the requested user, and openRequestCount counts live open ones", async () => {
    const now = new Date("2026-11-20T10:00:00Z");
    await t.owner`insert into payment_links (id, user_id, slug, amount, requested_from) values (${LINK}, ${ADA}, 'aaaaaaaa', 5000000, ${BOB})`;
    expect(await t.uow.run((r) => r.links.dismissRequest(ADA, LINK, now))).toBe(false);
    expect(await t.uow.run((r) => r.links.dismissRequest(BOB, LINK, now))).toBe(true);
    expect(await t.uow.run((r) => r.links.countOpenRequests(ADA, now))).toBe(1);
    await t.owner`update payment_links set status = 'closed' where id = ${LINK}`;
    expect(await t.uow.run((r) => r.links.countOpenRequests(ADA, now))).toBe(0);
  });

  it("countRequestsTo counts one requester's requests to one person since a time, whatever their status", async () => {
    const at = (h: number) => new Date(`2026-11-20T${String(h).padStart(2, "0")}:00:00Z`);
    const ids = ["0192f0a0-0000-7000-8000-0000000000b1", "0192f0a0-0000-7000-8000-0000000000b2", "0192f0a0-0000-7000-8000-0000000000b3"];
    await t.owner`insert into payment_links (id, user_id, slug, amount, requested_from, status, created_at) values
      (${ids[0] ?? ""}, ${ADA}, 'bbbbbbb1', 5000000, ${BOB}, 'closed', ${at(8)}),
      (${ids[1] ?? ""}, ${ADA}, 'bbbbbbb2', 5000000, ${BOB}, 'open', ${at(12)}),
      (${ids[2] ?? ""}, ${ADA}, 'bbbbbbb3', 5000000, null, 'open', ${at(12)})`;
    expect(await t.uow.run((r) => r.links.countRequestsTo(ADA, BOB, at(0)))).toBe(2);
    expect(await t.uow.run((r) => r.links.countRequestsTo(ADA, BOB, at(9)))).toBe(1);
    expect(await t.uow.run((r) => r.links.countRequestsTo(BOB, ADA, at(0)))).toBe(0);
  });

  it("listSentRequests names the requested user, and paidAt is null until a receipt exists", async () => {
    await t.owner`insert into payment_links (id, user_id, slug, amount, requested_from) values (${LINK}, ${ADA}, 'aaaaaaaa', 5000000, ${BOB})`;
    const [row] = await t.uow.run((r) => r.links.listSentRequests(ADA));
    expect(row).toMatchObject({ id: LINK, requestee: { username: "bob", displayName: "Bob" }, paidAt: null, requestedFrom: BOB });
    expect(await t.uow.run((r) => r.links.listSentRequests(BOB))).toEqual([]);
  });

  describe("paidAt is the earliest paying receipt", () => {
    const T1 = new Date("2026-11-20T10:00:00Z");
    const T2 = new Date("2026-11-20T11:00:00Z");
    const TX = (n: number) => `0x${String(n).repeat(64)}`;
    async function receipt(n: number, at: Date, over: { linkId?: string; transferId?: string }) {
      const dep = `0192f0a0-0000-7000-8000-0000000001${n}0`;
      await t.owner`insert into ledger_accounts (key, kind, normal_side) values (${`user:${ADA}:available`}, 'user_available', 'credit'), ('holder:fake:a1:USDC', 'holder', 'debit') on conflict do nothing`;
      await t.uow.run(async (r) => {
        await r.deposits.insertDeposit({
          id: dep, chain: "base", txHash: TX(n), logIndex: 0, userId: ADA, toAddress: "0xab12ab12ab12ab12ab12ab12ab12ab12ab12ab12",
          tokenContract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", asset: "USDC", rawAmount: 5_000_000n, amount: usd(5_000_000n),
          status: "credited", entryKey: `deposit:base:${TX(n)}:0`, createdAt: at,
        });
        await r.ledger.post(depositEntry({ userId: ADA, provider: "fake", providerAccountId: "a1", asset: "USDC", chain: "base", txHash: TX(n), logIndex: 0, amount: usd(5_000_000n) }));
        await r.deposits.insertReceipt({
          id: `0192f0a0-0000-7000-8000-0000000002${n}0`, serial: `STL-000${n}-0000`, depositId: dep, userId: ADA,
          linkId: over.linkId ?? null, intentId: over.linkId ? INTENT : null, payerName: over.linkId ? "Hans" : null,
          amount: usd(5_000_000n), transferId: over.transferId ?? null, createdAt: at,
        });
      });
    }
    const INTENT = "0192f0a0-0000-7000-8000-0000000000e1";
    beforeEach(async () => {
      await t.owner`insert into payment_links (id, user_id, slug, amount, requested_from, status) values (${LINK}, ${ADA}, 'aaaaaaaa', 5000000, ${BOB}, 'paid')`;
    });

    it("a payer's receipt on the link", async () => {
      await t.owner`insert into payer_intents (id, user_id, link_id, payer_name, amount, expires_at, status) values (${INTENT}, ${ADA}, ${LINK}, 'Hans', 5000000, now() + interval '1 hour', 'matched')`;
      await receipt(1, T1, { linkId: LINK });
      const [row] = await t.uow.run((r) => r.links.listSentRequests(ADA));
      expect(row?.paidAt).toEqual(T1);
    });

    async function sendFor(): Promise<string> {
      const TR = "0192f0a0-0000-7000-8000-0000000000f1";
      const Q = "0192f0a0-0000-7000-8000-0000000000f2";
      const addr = "0xab12ab12ab12ab12ab12ab12ab12ab12ab12ab12";
      await t.owner`insert into transfer_quotes (id, user_id, kind, recipient_user_id, to_address, amount_usd, buffer_usd, estimate_usd, link_id, risk_version, limits_version, flags_version, expires_at)
        values (${Q}, ${BOB}, 'send', ${ADA}, ${addr}, 5000000, 100000, 50000, ${LINK}, 1, 1, 1, now())`;
      await t.owner`insert into transfers (id, user_id, serial, quote_id, kind, recipient_user_id, to_address, amount_usd, buffer_usd, link_id, state)
        values (${TR}, ${BOB}, 'STL-0TRF-0001', ${Q}, 'send', ${ADA}, ${addr}, 5000000, 100000, ${LINK}, 'completed')`;
      return TR;
    }

    it("a send receipt through transfers.link_id and receipts.transfer_id", async () => {
      await receipt(2, T2, { transferId: await sendFor() });
      const [row] = await t.uow.run((r) => r.links.listSentRequests(ADA));
      expect(row?.paidAt).toEqual(T2);
    });

    it("the earliest paying receipt wins when both kinds exist", async () => {
      await t.owner`insert into payer_intents (id, user_id, link_id, payer_name, amount, expires_at, status) values (${INTENT}, ${ADA}, ${LINK}, 'Hans', 5000000, now() + interval '1 hour', 'matched')`;
      await receipt(1, T2, { linkId: LINK });
      await receipt(2, T1, { transferId: await sendFor() });
      const [row] = await t.uow.run((r) => r.links.listSentRequests(ADA));
      expect(row?.paidAt).toEqual(T1);
    });
  });
});
