import { parseUsd, usd } from "@settle/contracts";
import { FixedClock } from "@settle/fakes";
import { pushKeys, pushOn, useTestDb } from "@settle/persistence/testing";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { closeLink, createLink, dismissRequest, listLinks, listRequests, SLUG_ALPHABET, type LinkDeps } from "./links.js";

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

describe("requests addressed to a user", () => {
  const rows = (topic: string) => t.owner<{ key: string; payload: Record<string, unknown> }[]>`select key, payload from outbox where topic = ${topic}`;
  const REQ = "notify.request_received";

  it("a request to a username notifies that user once", async () => {
    await addUsers();
    const r = await createLink(deps(), U1, { amount: parseUsd("25"), note: "Rent", requestFrom: "bob" });
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    const sent = await rows(REQ);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ key: `link:${r.value.linkId}`, payload: { linkId: r.value.linkId } });
    // Only the link id: no contact, name or amount rides in the payload.
    expect(Object.keys(sent[0]?.payload ?? {})).toEqual(["linkId"]);
    const [l] = await t.owner<{ requested_from: string }[]>`select requested_from from payment_links where id = ${r.value.linkId}`;
    expect(l?.requested_from).toBe(U2);
    // The outbox dedupes by key: enqueueing the same key again is a no-op.
    await t.uow.run((x) => x.outbox.enqueue({ topic: REQ, key: `link:${r.value.linkId}`, payload: { linkId: "other" } }));
    const after = await rows(REQ);
    expect(after).toHaveLength(1);
    expect(after[0]?.payload).toEqual({ linkId: r.value.linkId });
  });

  it("queues a push with the request email, for someone with push on", async () => {
    await addUsers();
    await pushOn(t, U2);
    const r = await createLink(deps(), U1, { amount: parseUsd("25"), requestFrom: "bob" });
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    expect(await pushKeys(t)).toEqual([`request:${r.value.linkId}`]);
  });

  it("a link without requestFrom queues no notice", async () => {
    await addUsers();
    await createLink(deps(), U1, { amount: parseUsd("25") });
    expect(await rows(REQ)).toHaveLength(0);
  });

  it("a request to yourself is refused", async () => {
    await addUsers();
    const r = await createLink(deps(), U1, { amount: parseUsd("25"), requestFrom: "@Ada" });
    expect(r).toMatchObject({ kind: "rejected", code: "VALIDATION" });
    expect(await rows(REQ)).toHaveLength(0);
    expect(await listLinks(deps(), U1)).toHaveLength(0);
  });

  it("a request for no amount to a user is refused", async () => {
    await addUsers();
    expect(await createLink(deps(), U1, { note: "hi", requestFrom: "bob" })).toMatchObject({ kind: "rejected", code: "VALIDATION" });
  });

  it("a request to an unknown or malformed username is refused", async () => {
    await addUsers();
    expect(await createLink(deps(), U1, { amount: parseUsd("5"), requestFrom: "nobody" })).toMatchObject({ kind: "rejected", code: "VALIDATION" });
    expect(await createLink(deps(), U1, { amount: parseUsd("5"), requestFrom: "a b" })).toMatchObject({ kind: "rejected", code: "VALIDATION" });
  });

  it("at most 20 open requests from one requester", async () => {
    await addUsers();
    // Three a day to one person (the per-pair cap), so the 20 are made over seven days.
    const on = (day: number) => deps({ clock: new FixedClock(new Date(NOW.getTime() + day * 86_400_000)) });
    for (let i = 0; i < 20; i++) expect((await createLink(on(Math.floor(i / 3)), U1, { amount: parseUsd("5"), requestFrom: "bob" })).kind).toBe("ok");
    expect(await createLink(on(7), U1, { amount: parseUsd("5"), requestFrom: "bob" })).toMatchObject({ kind: "rejected", code: "VALIDATION" });
    // A closed one frees a slot.
    const [first] = await listLinks(deps(), U1);
    await closeLink(deps(), U1, first?.id ?? "");
    expect((await createLink(on(7), U1, { amount: parseUsd("5"), requestFrom: "bob" })).kind).toBe("ok");
  });

  it("at most 3 requests a Lagos day from one requester to one person; the 4th is refused and notifies no one", async () => {
    await addUsers();
    await t.owner`insert into users (id, username, display_name) values ('0192f0a0-0000-7000-8000-000000000003', 'chidi', 'Chidi')`;
    const late = deps({ clock: new FixedClock(new Date("2026-11-16T22:59:00Z")) }); // 23:59 in Lagos
    for (let i = 0; i < 3; i++) expect((await createLink(late, U1, { amount: parseUsd("5"), requestFrom: "bob" })).kind).toBe("ok");
    expect(await createLink(late, U1, { amount: parseUsd("5"), requestFrom: "@Bob" })).toEqual({
      kind: "rejected",
      code: "RATE_LIMITED",
      message: "You've asked Bob a few times today. Nothing was changed. Try again tomorrow.",
    });
    expect(await rows(REQ)).toHaveLength(3);
    expect(await listLinks(deps(), U1)).toHaveLength(3);
    // Closing one does not free the day's asks.
    const [first] = await listLinks(deps(), U1);
    await closeLink(deps(), U1, first?.id ?? "");
    expect((await createLink(late, U1, { amount: parseUsd("5"), requestFrom: "bob" })).kind).toBe("rejected");
    // Someone else is a different pair; a plain link is not a request.
    expect((await createLink(late, U1, { amount: parseUsd("5"), requestFrom: "chidi" })).kind).toBe("ok");
    expect((await createLink(late, U1, { amount: parseUsd("5") })).kind).toBe("ok");
    // The Lagos day turns at 23:00 UTC.
    const tomorrow = deps({ clock: new FixedClock(new Date("2026-11-16T23:00:00Z")) });
    expect((await createLink(tomorrow, U1, { amount: parseUsd("5"), requestFrom: "bob" })).kind).toBe("ok");
  });

  it("forYou excludes expired, paid and dismissed requests, and sent shows each status", async () => {
    await addUsers();
    // One a day, the last today: three requests to one person a Lagos day is the cap.
    let daysAgo = 5;
    const mk = async (over: { expiresAt?: Date; note?: string } = {}) => {
      daysAgo -= 1;
      const on = deps({ clock: new FixedClock(new Date(NOW.getTime() - daysAgo * 86_400_000)) });
      const r = await createLink(on, U1, { amount: parseUsd("10"), requestFrom: "bob", ...over });
      if (r.kind !== "ok") throw new Error(JSON.stringify(r));
      return r.value.linkId;
    };
    const live = await mk({ note: "Dinner" });
    const dismissed = await mk();
    const paid = await mk();
    const closed = await mk();
    const expiring = await mk({ expiresAt: new Date("2026-11-16T11:00:00Z") });
    await dismissRequest(deps(), U2, dismissed);
    await t.owner`update payment_links set status = 'paid' where id = ${paid}`;
    await closeLink(deps(), U1, closed);
    const later = deps({ clock: new FixedClock(new Date("2026-11-16T12:00:00Z")) });

    const mine = await listRequests(later, U2);
    expect(mine.forYou.map((x) => x.id)).toEqual([live]);
    expect(mine.forYou[0]).toEqual({ id: live, from: { username: "ada", displayName: "Ada" }, amount: parseUsd("10"), note: "Dinner", expiresAt: null });
    expect(mine.sent).toEqual([]);

    const sent = await listRequests(later, U1);
    expect(sent.forYou).toEqual([]);
    const status = Object.fromEntries(sent.sent.map((x) => [x.id, x.status]));
    expect(status).toEqual({ [live]: "waiting", [dismissed]: "waiting", [paid]: "paid", [closed]: "closed", [expiring]: "expired" });
    expect(sent.sent.find((x) => x.id === live)).toMatchObject({ amount: parseUsd("10"), note: "Dinner", requestedFrom: { username: "bob", displayName: "Bob" }, paidAt: null });
  });

  it("only the requested user can dismiss", async () => {
    await addUsers();
    const r = await createLink(deps(), U1, { amount: parseUsd("10"), requestFrom: "bob" });
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    expect(await dismissRequest(deps(), U1, r.value.linkId)).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
    expect(await dismissRequest(deps(), U2, "not-an-id")).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
    expect((await listRequests(deps(), U2)).forYou).toHaveLength(1);
    expect(await dismissRequest(deps(), U2, r.value.linkId)).toEqual({ kind: "ok", value: null });
    expect((await listRequests(deps(), U2)).forYou).toHaveLength(0);
    // Again is fine, and the link itself is untouched: still open.
    expect(await dismissRequest(deps(), U2, r.value.linkId)).toEqual({ kind: "ok", value: null });
    expect((await listLinks(deps(), U1))[0]?.status).toBe("open");
  });
});
