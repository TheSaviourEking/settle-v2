import { useTestDb } from "@settle/persistence/testing";
import { describe, expect, it } from "vitest";
import { getIntentStatus, getMe, getPublicProfile, usernameAvailable } from "./profile.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";

async function seed(): Promise<void> {
  await t.owner`insert into users (id, username, display_name, wallet_status, created_at)
    values (${ADA}, 'ada', 'Ada Okonkwo', 'ready', '2026-03-15T23:59:59Z')`;
  await t.owner`insert into ledger_accounts (key, kind, normal_side) values (${`user:${ADA}:available`}, 'user_available', 'credit')`;
}

describe("profile queries", () => {
  it("getMe returns the profile and the ledger balance", async () => {
    await seed();
    expect(await getMe({ uow: t.uow }, ADA)).toEqual({
      username: "ada",
      displayName: "Ada Okonkwo",
      tier: 1,
      walletStatus: "ready",
      balance: 0n,
    });
    expect(await getMe({ uow: t.uow }, "0192f0a0-0000-7000-8000-0000000000ff")).toBeNull();
  });
  it("getPublicProfile exposes only name, username and member-since month (UTC)", async () => {
    await seed();
    expect(await getPublicProfile({ uow: t.uow }, "ADA")).toEqual({ username: "ada", displayName: "Ada Okonkwo", memberSince: "2026-03" });
    expect(await getPublicProfile({ uow: t.uow }, "nobody")).toBeNull();
    expect(await getPublicProfile({ uow: t.uow }, "a b")).toBeNull();
  });
  it("usernameAvailable is false for taken, reserved and malformed names", async () => {
    await seed();
    const a = (u: string) => usernameAvailable({ uow: t.uow }, u);
    expect([await a("ada"), await a("admin"), await a("x"), await a("zed")]).toEqual([false, false, false, true]);
  });
  it("getIntentStatus is null for an unknown or malformed id", async () => {
    expect(await getIntentStatus({ uow: t.uow }, "nope")).toBeNull();
    expect(await getIntentStatus({ uow: t.uow }, "0192f0a0-0000-7000-8000-0000000000ff")).toBeNull();
  });
});
