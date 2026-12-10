import { parseUsd, usd } from "@settle/contracts";
import { FixedClock } from "@settle/fakes";
import { randomBytes } from "node:crypto";
import { useTestDb } from "@settle/persistence/testing";
import { describe, expect, it } from "vitest";
import { createIntent, type IntentDeps } from "./intents.js";
import type { LinkDeps } from "./links.js";
import { closeLink, createLink, listLinks } from "./links.js";

const t = useTestDb();
const U1 = "0192f0a0-0000-7000-8000-000000000001";
const U2 = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-11-16T10:00:00Z");
const BASE_ADDR = "0xabcdef0123456789abcdef0123456789abcdef01";

async function setup(opts: { status?: string } = {}): Promise<void> {
  const status = opts.status ?? "ready";
  await t.owner`insert into users (id, username, display_name, wallet_status) values (${U1}, 'ada', 'Ada', ${status}), (${U2}, 'bob', 'Bob', 'ready')`;
  await t.owner`insert into wallet_addresses (chain, address, user_id, provider_account_id) values
    ('base', ${BASE_ADDR}, ${U1}, 'a1'),
    ('ethereum', '0x1111111111111111111111111111111111111111', ${U1}, 'a1'),
    ('bsc', '0x2222222222222222222222222222222222222222', ${U1}, 'a1'),
    ('solana', 'SoLaNaAddr1111', ${U1}, 'a1')`;
}
const clock = () => new FixedClock(NOW);
const deps = (over: Partial<IntentDeps> = {}): IntentDeps => ({
  uow: t.uow,
  clock: clock(),
  payable: [{ chain: "base", asset: "USDC" }],
  ...over,
});
const linkDeps = (over: Partial<LinkDeps> = {}): LinkDeps => ({
  uow: t.uow,
  clock: clock(),
  random: { bytes: (n) => new Uint8Array(randomBytes(n)), digits: () => "000000" },
  ...over,
});
const input = (over: Record<string, unknown> = {}) => ({
  username: "ada",
  payerName: "Chidi",
  amount: parseUsd("10"),
  ...over,
});
const code = (r: { kind: string; code?: string }): string => (r.kind === "rejected" ? (r.code ?? "") : r.kind);

describe("createIntent", () => {
  it("intent exposes only enabled base USDC address", async () => {
    await setup();
    const r = await createIntent(deps(), input());
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(r.value.addresses).toEqual([{ chain: "base", address: BASE_ADDR }]);
    expect(r.value.expiresAt).toEqual(new Date("2026-11-16T12:00:00Z"));
    const [row] = await t.owner<{ amount: string; payer_name: string; user_id: string; expires_at: Date; created_at: Date; status: string }[]>`
      select * from payer_intents where id = ${r.value.intentId}`;
    expect(row).toMatchObject({ amount: "10000000", payer_name: "Chidi", user_id: U1, status: "open" });
    expect(row?.created_at).toEqual(NOW);
    expect(row?.expires_at).toEqual(new Date("2026-11-16T12:00:00Z"));
  });

  it("intersects stored addresses with the payable list", async () => {
    await setup();
    const r = await createIntent(
      deps({ payable: [{ chain: "bsc", asset: "USDC" }, { chain: "base", asset: "USDC" }] }),
      input(),
    );
    if (r.kind !== "ok") throw new Error("expected ok");
    expect(r.value.addresses.map((a) => a.chain).sort()).toEqual(["base", "bsc"]);
    const none = await createIntent(deps({ payable: [] }), input());
    expect(code(none)).toBe("PROVIDER_UNAVAILABLE");
  });

  it("createIntent for unknown username is NOT_FOUND", async () => {
    await setup();
    expect(code(await createIntent(deps(), input({ username: "nobody" })))).toBe("NOT_FOUND");
  });

  it("matches the username case-insensitively", async () => {
    await setup();
    expect((await createIntent(deps(), input({ username: " ADA " }))).kind).toBe("ok");
  });

  it("rejects a payee whose wallet is not ready", async () => {
    await setup({ status: "pending" });
    const r = await createIntent(deps(), input());
    expect(r).toEqual({ kind: "rejected", code: "PROVIDER_UNAVAILABLE", message: "This person can't receive payments yet" });
    expect((await t.owner`select 1 from payer_intents`).length).toBe(0);
  });

  it("validates the amount: positive and at least $1", async () => {
    await setup();
    for (const a of [usd(0n), usd(-1n), usd(999_999n)]) {
      expect(code(await createIntent(deps(), input({ amount: a })))).toBe("VALIDATION");
    }
    expect((await createIntent(deps(), input({ amount: usd(1_000_000n) }))).kind).toBe("ok");
  });

  it("normalises the payer name and keeps it as plain text", async () => {
    await setup();
    const r = await createIntent(deps(), input({ payerName: "  Chidi \n  <b>Eze</b>  " }));
    if (r.kind !== "ok") throw new Error("expected ok");
    const [row] = await t.owner<{ payer_name: string }[]>`select payer_name from payer_intents where id = ${r.value.intentId}`;
    expect(row?.payer_name).toBe("Chidi <b>Eze</b>");
    for (const n of ["", "   ", "\n\t", "x".repeat(61)]) {
      expect(code(await createIntent(deps(), input({ payerName: n })))).toBe("VALIDATION");
    }
    expect((await createIntent(deps(), input({ payerName: "x".repeat(60) }))).kind).toBe("ok");
  });

  it("validates the note", async () => {
    await setup();
    expect(code(await createIntent(deps(), input({ note: "x".repeat(81) })))).toBe("VALIDATION");
    const r = await createIntent(deps(), input({ note: "  for lunch  " }));
    if (r.kind !== "ok") throw new Error("expected ok");
    const [row] = await t.owner<{ note: string | null }[]>`select note from payer_intents where id = ${r.value.intentId}`;
    expect(row?.note).toBe("for lunch");
  });

  it("closed link rejects new intents", async () => {
    await setup();
    await createLink(linkDeps(), U1, { note: "x" });
    const [l] = await listLinks(linkDeps(), U1);
    const id = l?.id ?? "";
    const slug = l?.slug ?? "";
    expect((await createIntent(deps(), input({ slug }))).kind).toBe("ok");
    await closeLink(linkDeps(), U1, id);
    expect(await createIntent(deps(), input({ slug }))).toMatchObject({ kind: "rejected", code: "CONFLICT" });
  });

  it("rejects another user's link, an unknown link and an expired link as NOT_FOUND", async () => {
    await setup();
    await createLink(linkDeps(), U2, { note: "bobs" });
    const [bobs] = await listLinks(linkDeps(), U2);
    expect(code(await createIntent(deps(), input({ slug: bobs?.slug })))).toBe("NOT_FOUND");
    expect(code(await createIntent(deps(), input({ slug: "zzzzzzzz" })))).toBe("NOT_FOUND");
    expect(code(await createIntent(deps(), input({ slug: "garbage!" })))).toBe("NOT_FOUND");

    const c = clock();
    await createLink(linkDeps({ clock: c }), U1, { note: "soon", expiresAt: new Date("2026-11-16T11:00:00Z") });
    const [soon] = await listLinks(linkDeps(), U1);
    expect((await createIntent(deps({ clock: c }), input({ slug: soon?.slug }))).kind).toBe("ok");
    c.advance(60 * 60_000); // exactly at expiry: no longer live
    expect(code(await createIntent(deps({ clock: c }), input({ slug: soon?.slug })))).toBe("NOT_FOUND");
  });

  it("requires the intent amount to equal a link's fixed amount", async () => {
    await setup();
    await createLink(linkDeps(), U1, { amount: parseUsd("25") });
    const [l] = await listLinks(linkDeps(), U1);
    expect(code(await createIntent(deps(), input({ slug: l?.slug, amount: parseUsd("24.999999") })))).toBe("VALIDATION");
    expect(code(await createIntent(deps(), input({ slug: l?.slug, amount: parseUsd("26") })))).toBe("VALIDATION");
    expect((await createIntent(deps(), input({ slug: l?.slug, amount: parseUsd("25") }))).kind).toBe("ok");
  });

  it("a slug of another user's link never resolves, even when the owner has the same slug", async () => {
    await setup();
    await createLink(linkDeps(), U1, { amount: parseUsd("25") });
    const [l] = await listLinks(linkDeps(), U1);
    expect(code(await createIntent(deps(), input({ username: "bob", slug: l?.slug, amount: parseUsd("25") })))).toBe("NOT_FOUND");
  });

  it("a paid link rejects new intents", async () => {
    await setup();
    await createLink(linkDeps(), U1, { amount: parseUsd("25") });
    const [l] = await listLinks(linkDeps(), U1);
    await t.owner`update payment_links set status = 'paid'`;
    expect(code(await createIntent(deps(), input({ slug: l?.slug, amount: parseUsd("25") })))).toBe("CONFLICT");
  });

  it("amounts are whole cents", async () => {
    await setup();
    expect(await createIntent(deps(), input({ amount: parseUsd("10.005") }))).toMatchObject({ kind: "rejected", code: "VALIDATION", message: "Amounts are in whole cents" });
    expect(code(await createIntent(deps(), input({ amount: parseUsd("10.000001") })))).toBe("VALIDATION");
    expect((await createIntent(deps(), input({ amount: parseUsd("10.01") }))).kind).toBe("ok");
  });

  it("a link without a fixed amount accepts any valid amount and records the link", async () => {
    await setup();
    await createLink(linkDeps(), U1, { note: "open amount" });
    const [l] = await listLinks(linkDeps(), U1);
    const r = await createIntent(deps(), input({ slug: l?.slug, amount: parseUsd("3.5") }));
    if (r.kind !== "ok") throw new Error("expected ok");
    const [row] = await t.owner<{ link_id: string }[]>`select link_id from payer_intents where id = ${r.value.intentId}`;
    expect(row?.link_id).toBe(l?.id);
  });

  it("rejects control, bidi and zero-width characters in names and notes", async () => {
    await setup();
    for (const bad of ["Ch\u202Eidi", "Ch\u200Bidi", "Ch\u0000idi", "Ch\u2028idi", "Ch\u0007idi"]) {
      expect(code(await createIntent(deps(), input({ payerName: bad })))).toBe("VALIDATION");
      expect(code(await createIntent(deps(), input({ note: bad })))).toBe("VALIDATION");
    }
    expect((await t.owner`select 1 from payer_intents`).length).toBe(0);
    const lr = await createLink(linkDeps(), U1, { note: "a\u202Eb" });
    expect(lr).toMatchObject({ kind: "rejected", code: "VALIDATION" });
    expect(await createLink(linkDeps(), U1, { note: "a\u0000b" })).toMatchObject({ code: "VALIDATION" });
  });

  it("counts length in code points and normalises to NFC", async () => {
    await setup();
    expect((await createIntent(deps(), input({ payerName: "\u{1F600}".repeat(60) }))).kind).toBe("ok");
    expect(code(await createIntent(deps(), input({ payerName: "\u{1F600}".repeat(61) })))).toBe("VALIDATION");
    expect((await createIntent(deps(), input({ note: "\u{1F600}".repeat(80) }))).kind).toBe("ok");
    const r = await createIntent(deps(), input({ payerName: "Cafe\u0301" }));
    if (r.kind !== "ok") throw new Error("expected ok");
    const [row] = await t.owner<{ payer_name: string }[]>`select payer_name from payer_intents where id = ${r.value.intentId}`;
    expect(row?.payer_name).toBe("Caf\u00e9");
  });

  it("caps live intents at 20 per payee, even under concurrency", async () => {
    await setup();
    const results = await Promise.all(Array.from({ length: 25 }, () => createIntent(deps(), input())));
    expect(results.filter((r) => r.kind === "ok")).toHaveLength(20);
    expect(results.filter((r) => r.kind === "rejected" && r.code === "RATE_LIMITED")).toHaveLength(5);
    // Another payee is unaffected.
    expect((await createIntent(deps(), input({ username: "bob" }))).kind).toBe("rejected"); // bob has no wallet address
  });

  it("expired and matched intents do not count toward the cap", async () => {
    await setup();
    const c = clock();
    for (let k = 0; k < 20; k++) await createIntent(deps({ clock: c }), input());
    expect(await createIntent(deps({ clock: c }), input())).toMatchObject({
      kind: "rejected",
      code: "RATE_LIMITED",
      message: "Too many open payments for this person. Nothing was changed. Try again later.",
    });
    await t.owner`update payer_intents set status = 'matched' where id in (select id from payer_intents limit 1)`;
    expect((await createIntent(deps({ clock: c }), input())).kind).toBe("ok");
    c.advance(2 * 60 * 60_000); // all remaining expire
    expect((await createIntent(deps({ clock: c }), input())).kind).toBe("ok");
  });
});
