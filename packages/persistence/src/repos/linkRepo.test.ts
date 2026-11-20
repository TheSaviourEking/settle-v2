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

  it("listSentRequests names the requested user, and paidAt is null until a receipt exists", async () => {
    await t.owner`insert into payment_links (id, user_id, slug, amount, requested_from) values (${LINK}, ${ADA}, 'aaaaaaaa', 5000000, ${BOB})`;
    const [row] = await t.uow.run((r) => r.links.listSentRequests(ADA));
    expect(row).toMatchObject({ id: LINK, requestee: { username: "bob", displayName: "Bob" }, paidAt: null, requestedFrom: BOB });
    expect(await t.uow.run((r) => r.links.listSentRequests(BOB))).toEqual([]);
  });
});
