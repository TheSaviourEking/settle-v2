import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { usd } from "@settle/contracts";
import { depositEntry, holder, userAvailable } from "@settle/domain";
import { useTestDb } from "./test/harness.js";

// The restore drill's integrity check (deploy/postgres/balance-check.sql), run here against the
// Phase 1 test database: zero rows on a sound ledger, a row once the books are broken.
const SQL = readFileSync(resolve(import.meta.dirname, "../../../deploy/postgres/balance-check.sql"), "utf8");
const ctx = useTestDb();

const USER = userAvailable("u1");
const HOLDER = holder("p", "acc", "USDC");

async function buildLedger(): Promise<string> {
  await ctx.uow.run(async (r) => {
    await r.ledger.ensureAccount(USER, "user_available");
    await r.ledger.ensureAccount(HOLDER, "holder");
  });
  let first = "";
  for (let i = 0; i < 3; i++) {
    const res = await ctx.uow.run((r) =>
      r.ledger.post(
        depositEntry({
          userId: "u1", provider: "p", providerAccountId: "acc", asset: "USDC", chain: "base",
          txHash: "0x" + String(i + 1).repeat(64), logIndex: 0, amount: usd(100_000_000n * BigInt(i + 1)),
        }),
      ),
    );
    if (i === 0) first = res.entryId;
  }
  return first;
}

describe("balance-check.sql", () => {
  it("returns zero rows on a ledger built through the use cases", async () => {
    await buildLedger();
    expect(await ctx.owner.unsafe(SQL)).toHaveLength(0);
  });

  it("returns zero rows on an empty ledger", async () => {
    expect(await ctx.owner.unsafe(SQL)).toHaveLength(0);
  });

  it("returns one row when an unbalanced posting is planted (triggers off, projection kept in step)", async () => {
    const entryId = await buildLedger();
    await ctx.owner.begin(async (tx) => {
      await tx.unsafe("set local session_replication_role = replica");
      await tx`insert into postings (entry_id, account_key, amount) values (${entryId}, ${USER}, 5)`;
      // Keep the projection equal to postings so only the unbalanced entry is wrong.
      await tx`update account_balances set sum = sum + 5 where account_key = ${USER}`;
    });
    const rows = await ctx.owner.unsafe(SQL);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ problem: "unbalanced_entry" });
  });

  it("returns a row when the balance projection drifts from the postings", async () => {
    await buildLedger();
    await ctx.owner`update account_balances set sum = sum + 1 where account_key = ${USER}`;
    const rows = await ctx.owner.unsafe(SQL);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ problem: "balance_mismatch" });
  });

  it("returns a row for an account with postings but no projection row", async () => {
    await buildLedger();
    await ctx.owner`delete from account_balances where account_key = ${HOLDER}`;
    expect(await ctx.owner.unsafe(SQL)).toHaveLength(1);
  });
});
