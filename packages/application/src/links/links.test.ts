import { parseUsd, usd } from "@settle/contracts";
import { FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { closeLink, createLink, listLinks, SLUG_ALPHABET, type LinkDeps } from "./links.js";

const t = useTestDb();
const U1 = "0192f0a0-0000-7000-8000-000000000001";
const U2 = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-11-16T10:00:00Z");

async function addUsers(): Promise<void> {
  await t.owner`insert into users (id, username, display_name) values (${U1}, 'ada', 'Ada'), (${U2}, 'bob', 'Bob')`;
}
const deps = (over: Partial<LinkDeps> = {}): LinkDeps => ({
  uow: t.uow,
  clock: new FixedClock(NOW),
  random: { bytes: (n) => new Uint8Array(randomBytes(n)), digits: () => "000000" },
  ...over,
});

describe("createLink", () => {
  it("stores a link with an 8-char slug from the alphabet", async () => {
    await addUsers();
    const r = await createLink(deps(), U1, { amount: parseUsd("25"), note: "Rent", expiresAt: new Date("2026-12-01T00:00:00Z") });
    expect(r.kind).toBe("ok");
    const links = await listLinks(deps(), U1);
    expect(links).toHaveLength(1);
    const l = links[0];
    expect(l?.slug).toMatch(new RegExp(`^[${SLUG_ALPHABET}]{8}$`));
    expect(l).toMatchObject({ userId: U1, amount: usd(25_000_000n), note: "Rent", status: "open" });
    expect(l?.expiresAt).toEqual(new Date("2026-12-01T00:00:00Z"));
  });

  it("the slug alphabet has 31 distinct characters", () => {
    expect(SLUG_ALPHABET).toBe("abcdefghjkmnpqrstuvwxyz23456789");
    expect(new Set(SLUG_ALPHABET).size).toBe(31);
  });

  it("validates amount, note and expiry", async () => {
    await addUsers();
    const code = async (i: Parameters<typeof createLink>[2]) => {
      const r = await createLink(deps(), U1, i);
      return r.kind === "rejected" ? r.code : r.kind;
    };
    expect(await code({ amount: usd(999_999n) })).toBe("VALIDATION");
    expect(await code({ amount: usd(0n) })).toBe("VALIDATION");
    expect(await code({ amount: usd(25_005_000n) })).toBe("VALIDATION"); // not whole cents
    expect(await code({ amount: usd(25_010_000n) })).toBe("ok");
    expect(await code({ amount: usd(-5_000_000n) })).toBe("VALIDATION");
    expect(await code({ note: "x".repeat(81) })).toBe("VALIDATION");
    expect(await code({ expiresAt: NOW })).toBe("VALIDATION");
    expect(await code({ expiresAt: new Date("2026-11-15T00:00:00Z") })).toBe("VALIDATION");
    expect(await code({ expiresAt: new Date(Number.NaN) })).toBe("VALIDATION");
    expect(await code({ amount: usd(1_000_000n), note: "x".repeat(80) })).toBe("ok");
    expect(await code({})).toBe("VALIDATION"); // the default link is not stored
  });

  it("retries on a slug collision", async () => {
    await addUsers();
    // First 8 draws are all 'a'; the second link would collide, so the generator must draw again.
    let call = 0;
    const random = {
      bytes: (n: number) => new Uint8Array(n).fill(call++ < 2 ? 0 : 1 + (call % 200)),
      digits: () => "000000",
    };
    const d = deps({ random });
    expect((await createLink(d, U1, { note: "a" })).kind).toBe("ok");
    expect((await createLink(d, U1, { note: "b" })).kind).toBe("ok");
    const slugs = (await listLinks(d, U1)).map((l) => l.slug);
    expect(new Set(slugs).size).toBe(2);
  });

  it("gives up with CONFLICT when every slug collides", async () => {
    await addUsers();
    const random = { bytes: (n: number) => new Uint8Array(n), digits: () => "000000" };
    const d = deps({ random });
    expect((await createLink(d, U1, { note: "a" })).kind).toBe("ok");
    const r = await createLink(d, U1, { note: "b" });
    expect(r).toMatchObject({ kind: "rejected", code: "CONFLICT" });
  });

  it("the same slug is allowed for different users", async () => {
    await addUsers();
    const d = deps({ random: { bytes: (n) => new Uint8Array(n), digits: () => "000000" } });
    expect((await createLink(d, U1, { note: "a" })).kind).toBe("ok");
    expect((await createLink(d, U2, { note: "a" })).kind).toBe("ok");
  });
});

describe("listLinks and closeLink", () => {
  it("lists only the user's own links, newest first", async () => {
    await addUsers();
    const clock = new FixedClock(NOW);
    const d = deps({ clock });
    await createLink(d, U1, { note: "first" });
    clock.advance(1000);
    await createLink(d, U1, { note: "second" });
    await createLink(d, U2, { note: "bobs" });
    expect((await listLinks(d, U1)).map((l) => l.note)).toEqual(["second", "first"]);
  });

  it("closes an own link, idempotently, and never another user's", async () => {
    await addUsers();
    await createLink(deps(), U1, { note: "x" });
    const [l] = await listLinks(deps(), U1);
    const id = l?.id ?? "";
    expect(await closeLink(deps(), U2, id)).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
    expect((await listLinks(deps(), U1))[0]?.status).toBe("open");
    expect((await closeLink(deps(), U1, id)).kind).toBe("ok");
    expect((await closeLink(deps(), U1, id)).kind).toBe("ok");
    expect((await listLinks(deps(), U1))[0]?.status).toBe("closed");
    expect(await closeLink(deps(), U1, "0192f0a0-0000-7000-8000-0000000000ff")).toMatchObject({ code: "NOT_FOUND" });
  });

  it("does not close a paid link", async () => {
    await addUsers();
    await createLink(deps(), U1, { note: "x" });
    const [l] = await listLinks(deps(), U1);
    await t.owner`update payment_links set status = 'paid'`;
    expect(await closeLink(deps(), U1, l?.id ?? "")).toMatchObject({ kind: "rejected", code: "CONFLICT" });
  });

  it("rejects a malformed link id as NOT_FOUND", async () => {
    await addUsers();
    expect(await closeLink(deps(), U1, "not-a-uuid")).toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("link grants", () => {
  it("the app role can change only status on links and intents", async () => {
    await addUsers();
    await createLink(deps(), U1, { note: "x" });
    const sql = t.db.$client;
    await expect(sql`update payment_links set amount = 1`).rejects.toThrow(/permission denied/);
    await expect(sql`update payment_links set note = 'y'`).rejects.toThrow(/permission denied/);
    await expect(sql`delete from payment_links`).rejects.toThrow(/permission denied/);
    await expect(sql`update payer_intents set amount = 1`).rejects.toThrow(/permission denied/);
    await sql`update payment_links set status = 'closed'`;
  });
});
