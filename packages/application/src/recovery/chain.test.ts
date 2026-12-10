import type { ContactChange, ContactRef } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { notMeChain } from "./chain.js";

const NOW = new Date("2026-12-08T10:00:00Z");
const DAY = 86_400_000;
const TTL = 30 * DAY;
const OWNER_EMAIL: ContactRef = { kind: "email", value: "ada@example.com" };
const OWNER_PHONE: ContactRef = { kind: "phone", value: "+2348011112222" };
const THIEF_EMAIL: ContactRef = { kind: "email", value: "thief@new.example" };
const THIEF_PHONE: ContactRef = { kind: "phone", value: "+2348099999999" };

let seq = 0;
/** A change made `daysAgo` days before NOW; ids sort as they are made (uuidv7-like). */
function change(daysAgo: number, oldContacts: ContactRef[], newContact: ContactRef, undoneDaysAgo: number | null = null): ContactChange {
  seq++;
  const createdAt = new Date(NOW.getTime() - daysAgo * DAY);
  return {
    id: `0192f0a0-0000-7000-8000-${String(100000 - daysAgo * 10).padStart(8, "0")}${String(seq).padStart(4, "0")}`,
    userId: "u",
    attemptId: `a${seq}`,
    oldContacts,
    newContact,
    notMeTokenSha256: `nm${seq}`,
    notMeExpiresAt: new Date(createdAt.getTime() + TTL),
    holdUntil: new Date(createdAt.getTime() + DAY),
    createdAt,
    undoneAt: undoneDaysAgo === null ? null : new Date(NOW.getTime() - undoneDaysAgo * DAY),
  };
}
/** T1 (the email) then T2 (the phone), both by an attacker: T2's snapshot carries T1's contact. */
const attack = (t1Undone: number | null, t2Undone: number | null) => {
  const t1 = change(5, [OWNER_EMAIL, OWNER_PHONE], THIEF_EMAIL, t1Undone);
  const t2 = change(3, [THIEF_EMAIL, OWNER_PHONE], THIEF_PHONE, t2Undone);
  return { t1, t2, all: [t1, t2] };
};

describe("notMeChain", () => {
  it("N1: only the newer change pressed, the older one live: refused as live, with the older link working", () => {
    const { t1, t2, all } = attack(null, 1);
    const c = notMeChain(all, [t2.id], TTL, NOW);
    expect(c.chain.map((x) => x.id)).toEqual([t1.id, t2.id]);
    expect(c.live.map((x) => x.id)).toEqual([t1.id]);
    expect(c.outOfOrder).toEqual([]);
    expect(c.linksWork).toBe(true);
    expect(c.earliest?.id).toBe(t1.id);
    expect(c.clean).toBe(false);
  });

  it("N2: the older change pressed first, then the newer: refused as out of order, and it stays refused", () => {
    const first = attack(2, null);
    const before = notMeChain(first.all, [first.t1.id], TTL, NOW);
    expect(before.outOfOrder.map((x) => x.id)).toEqual([first.t1.id]);
    expect(before.live.map((x) => x.id)).toEqual([first.t2.id]);
    const after = attack(2, 1);
    const c = notMeChain(after.all, [after.t1.id, after.t2.id], TTL, NOW);
    expect(c.live).toEqual([]);
    expect(c.outOfOrder.map((x) => x.id)).toEqual([after.t1.id]);
    expect(c.clean).toBe(false);
  });

  it("newest first: the newer change pressed, then the older: clean, and the snapshot to call is the earliest's", () => {
    const { t1, t2, all } = attack(1, 2);
    const c = notMeChain(all, [t2.id, t1.id], TTL, NOW);
    expect(c).toMatchObject({ live: [], outOfOrder: [], clean: true });
    expect(c.earliest?.oldContacts).toEqual([OWNER_EMAIL, OWNER_PHONE]);
  });

  it("presses at the same instant cannot be ordered, so they count as out of order", () => {
    const { t1, t2, all } = attack(1, 1);
    expect(notMeChain(all, [t1.id, t2.id], TTL, NOW).outOfOrder.map((x) => x.id)).toEqual([t1.id]);
  });

  it("the chain grows both ways through changes within the TTL of one already in it, and no further", () => {
    const far = change(200, [OWNER_EMAIL, OWNER_PHONE], THIEF_EMAIL); // live, but 100 days before the next
    // Pressed newest first: c, then b, then a.
    const a = change(100, [OWNER_EMAIL, OWNER_PHONE], THIEF_EMAIL, 47);
    const b = change(75, [THIEF_EMAIL, OWNER_PHONE], THIEF_PHONE, 48); // 25 days after a
    const c = change(50, [THIEF_EMAIL, THIEF_PHONE], OWNER_EMAIL, 49); // 25 days after b, 50 after a
    const chain = notMeChain([far, a, b, c], [b.id], TTL, NOW);
    expect(chain.chain.map((x) => x.id)).toEqual([a.id, b.id, c.id]);
    expect(chain.earliest?.id).toBe(a.id);
    expect(chain).toMatchObject({ live: [], outOfOrder: [], clean: true });
  });

  it("from the newest pressed change the walk reaches back step by step: c to b, then b to a", () => {
    const a = change(100, [OWNER_EMAIL, OWNER_PHONE], THIEF_EMAIL); // live: 50 days from c, 25 from b
    const b = change(75, [THIEF_EMAIL, OWNER_PHONE], THIEF_PHONE, 48);
    const c = change(50, [THIEF_EMAIL, THIEF_PHONE], OWNER_EMAIL, 49);
    const chain = notMeChain([a, b, c], [c.id], TTL, NOW);
    expect(chain.chain.map((x) => x.id)).toEqual([a.id, b.id, c.id]);
    expect(chain.live.map((x) => x.id)).toEqual([a.id]);
  });

  it("provenance: an old live change whose contact is in the earliest snapshot joins, whatever its age (N3)", () => {
    const old = change(60, [OWNER_EMAIL, OWNER_PHONE], THIEF_EMAIL);
    const pressed = change(5, [THIEF_EMAIL, OWNER_PHONE], OWNER_EMAIL, 1);
    const c = notMeChain([old, pressed], [pressed.id], TTL, NOW);
    expect(c.chain.map((x) => x.id)).toEqual([old.id, pressed.id]);
    expect(c.live.map((x) => x.id)).toEqual([old.id]);
    expect(c.linksWork).toBe(false); // its link expired 30 days after it was made
    expect(c.earliest?.id).toBe(old.id);
    expect(c.clean).toBe(false);
  });

  it("provenance repeats from each new earliest change: E's contact came from q2, whose snapshot's came from q1", () => {
    const X1: ContactRef = { kind: "email", value: "x1@thief.example" };
    const X2: ContactRef = { kind: "email", value: "x2@thief.example" };
    const q1 = change(150, [OWNER_EMAIL, OWNER_PHONE], X1);
    const q2 = change(100, [X1, OWNER_PHONE], X2);
    const e = change(5, [X2, OWNER_PHONE], THIEF_PHONE, 1);
    const c = notMeChain([q1, q2, e], [e.id], TTL, NOW);
    expect(c.chain.map((x) => x.id)).toEqual([q1.id, q2.id, e.id]);
    expect(c.live.map((x) => x.id)).toEqual([q2.id, q1.id]);
  });

  it("the owner's own old live recovery whose contact is NOT in the earliest snapshot does not block", () => {
    const old = change(60, [OWNER_EMAIL, OWNER_PHONE], { kind: "phone", value: "+2348077777777" });
    const pressed = change(5, [OWNER_EMAIL, OWNER_PHONE], THIEF_EMAIL, 1);
    const c = notMeChain([old, pressed], [pressed.id], TTL, NOW);
    expect(c.chain.map((x) => x.id)).toEqual([pressed.id]);
    expect(c.clean).toBe(true);
  });

  it("each change keeps its own window: a TTL lowered below the changes' spacing still reaches a change made under the old one", () => {
    // Not linked by provenance (its contact is not in the snapshot): only its own 30-day window reaches it.
    const t1 = change(5, [OWNER_EMAIL, OWNER_PHONE], { kind: "phone", value: "+2348077777777" });
    const t2 = change(3, [OWNER_EMAIL, OWNER_PHONE], THIEF_EMAIL, 1);
    const c = notMeChain([t1, t2], [t2.id], 3_600_000, NOW);
    expect(c.chain.map((x) => x.id)).toEqual([t1.id, t2.id]);
    expect(c.live.map((x) => x.id)).toEqual([t1.id]);
    expect(c.clean).toBe(false);
  });

  it("a live change whose link expired makes linksWork false", () => {
    const t1 = change(40, [OWNER_EMAIL, OWNER_PHONE], THIEF_EMAIL);
    const t2 = change(15, [THIEF_EMAIL, OWNER_PHONE], THIEF_PHONE, 1);
    const c = notMeChain([t1, t2], [t2.id], TTL, NOW);
    expect(c.live.map((x) => x.id)).toEqual([t1.id]);
    expect(c.linksWork).toBe(false);
  });

  it("live changes are listed newest first; a pressed id that is no change of the user starts nothing", () => {
    const t1 = change(6, [OWNER_EMAIL, OWNER_PHONE], THIEF_EMAIL);
    const t2 = change(4, [THIEF_EMAIL, OWNER_PHONE], THIEF_PHONE);
    const t3 = change(2, [THIEF_EMAIL, THIEF_PHONE], OWNER_PHONE, 1);
    expect(notMeChain([t1, t2, t3], [t3.id], TTL, NOW).live.map((x) => x.id)).toEqual([t2.id, t1.id]);
    expect(notMeChain([t1, t2, t3], ["0192f0a0-0000-7000-8000-ffffffffffff"], TTL, NOW)).toMatchObject({ chain: [], earliest: null, clean: true });
  });
});
