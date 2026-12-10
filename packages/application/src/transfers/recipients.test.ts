import { newId } from "@settle/contracts";
import { useTestDb } from "@settle/persistence/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { findRecipient, recentRecipients } from "./recipients.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const CY = "0192f0a0-0000-7000-8000-000000000003";
const NOW = new Date("2026-11-19T10:00:00Z");
const BOB_ADDR = "0xb0b0000000000000000000000000000000000b0b";
const CY_ADDR = "0xc0c0000000000000000000000000000000000c0c";

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name, wallet_status) values
    (${ADA}, 'ada', 'Ada', 'ready'), (${BOB}, 'bob', 'Bob Okafor', 'ready'), (${CY}, 'cyd', 'Cyd', 'pending')`;
  await t.uow.run((r) =>
    r.accounts.insertWallet({ userId: BOB, provider: "fake", providerAccountId: "acct-bob", addresses: [{ chain: "base", address: BOB_ADDR }], now: NOW }),
  );
});

const deps = () => ({ uow: t.uow });
const codeOf = (o: { kind: string; code?: string }) => (o.kind === "rejected" ? o.code : o.kind);

describe("findRecipient", () => {
  it("finds a ready user by username, any case, with or without @, and never returns an address or id", async () => {
    expect(await findRecipient(deps(), ADA, " @BOB ")).toEqual({ kind: "ok", value: { username: "bob", displayName: "Bob Okafor", verifiedBank: true } });
  });

  it("sending to yourself is CANNOT_SEND_TO_SELF", async () => {
    expect(codeOf(await findRecipient(deps(), ADA, "ada"))).toBe("CANNOT_SEND_TO_SELF");
  });

  it("a recipient without a ready wallet, or without a Base address, is RECIPIENT_NOT_READY", async () => {
    expect(codeOf(await findRecipient(deps(), ADA, "cyd"))).toBe("RECIPIENT_NOT_READY");
    await t.owner`update users set wallet_status = 'ready' where id = ${CY}`;
    expect(codeOf(await findRecipient(deps(), ADA, "cyd"))).toBe("RECIPIENT_NOT_READY");
    await t.uow.run((r) =>
      r.accounts.insertWallet({ userId: CY, provider: "fake", providerAccountId: "acct-cy", addresses: [{ chain: "base", address: CY_ADDR }], now: NOW }),
    );
    expect(codeOf(await findRecipient(deps(), ADA, "cyd"))).toBe("ok");
  });

  it("an unknown or malformed username is RECIPIENT_NOT_FOUND", async () => {
    expect(codeOf(await findRecipient(deps(), ADA, "nobody"))).toBe("RECIPIENT_NOT_FOUND");
    expect(codeOf(await findRecipient(deps(), ADA, "not a name!"))).toBe("RECIPIENT_NOT_FOUND");
    expect(codeOf(await findRecipient(deps(), ADA, ""))).toBe("RECIPIENT_NOT_FOUND");
  });
});

describe("recentRecipients", () => {
  async function sent(to: string, at: Date, state = "reserved") {
    const quoteId = newId();
    await t.owner`insert into transfer_quotes (id, user_id, kind, recipient_user_id, to_address, amount_usd, buffer_usd, estimate_usd, risk_version, limits_version, flags_version, expires_at, created_at)
      values (${quoteId}, ${ADA}, 'send', ${to}, ${BOB_ADDR}, 5000000, 100000, 50000, 1, 1, 1, ${at}, ${at})`;
    await t.owner`insert into transfers (id, user_id, serial, quote_id, kind, recipient_user_id, to_address, amount_usd, buffer_usd, state, created_at)
      values (${newId()}, ${ADA}, ${`STL-AAAA-${String(Math.floor(Math.random() * 10000)).padStart(4, "0")}`}, ${quoteId}, 'send', ${to}, ${BOB_ADDR}, 5000000, 100000, ${state}, ${at})`;
  }

  it("lists up to 5 people the user sent to, most recent first, with names", async () => {
    await sent(BOB, new Date(NOW.getTime() - 60_000));
    await sent(CY, NOW);
    await sent(BOB, new Date(NOW.getTime() - 120_000));
    expect(await recentRecipients(deps(), ADA)).toEqual([
      { username: "cyd", displayName: "Cyd", lastSentAt: NOW },
      { username: "bob", displayName: "Bob Okafor", lastSentAt: new Date(NOW.getTime() - 60_000) },
    ]);
    expect(await recentRecipients(deps(), BOB)).toEqual([]);
  });

  it("caps the list at 5", async () => {
    for (let n = 0; n < 6; n++) {
      const id = `0192f0a0-0000-7000-8000-0000000001${String(n).padStart(2, "0")}`;
      await t.owner`insert into users (id, username, display_name) values (${id}, ${`user${n}`}, ${`User ${n}`})`;
      await sent(id, new Date(NOW.getTime() + n * 1000));
    }
    const list = await recentRecipients(deps(), ADA);
    expect(list.map((x) => x.username)).toEqual(["user5", "user4", "user3", "user2", "user1"]);
  });
});
