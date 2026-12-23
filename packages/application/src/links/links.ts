import { newId, ok, rejected, type Outcome, type Usd } from "@settle/contracts";
import { lagosDayStart, validateUsername } from "@settle/domain";
import { cleanText } from "./text.js";
import type { Clock, PaymentLink, RandomSource, UnitOfWork } from "@settle/ports";
import { enqueuePush } from "../notify/pushQueue.js";

export type LinkDeps = { uow: UnitOfWork; clock: Clock; random: RandomSource };

/** Lowercase base32 without the look-alikes i, l, o, 0, 1. */
export const SLUG_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
export const SLUG_LENGTH = 8;
export const MIN_PAYMENT: Usd = 1_000_000n as Usd;
/** One cent in micro-units. Payer-facing amounts are whole cents, so what a payer sends is what the intent says. */
export const CENT = 10_000n;
export const NOTE_MAX = 80;
/** Open requests one person may have out at a time (P4 D8): a request notifies someone, so it is capped. */
export const OPEN_REQUESTS_MAX = 20;
/** Requests from one person to one other person per Lagos day: past this, the ask is refused and no one is notified. */
export const REQUESTS_PER_PAIR_PER_DAY = 3;
export const REQUEST_TOPIC = "notify.request_received";
const SLUG_ATTEMPTS = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isId = (v: string): boolean => UUID.test(v);

/** Uniform over the alphabet: bytes >= 248 (a multiple of 31) are discarded, so there is no modulo bias. */
function newSlug(random: RandomSource): string {
  const limit = 248;
  let out = "";
  while (out.length < SLUG_LENGTH) {
    for (const b of random.bytes(SLUG_LENGTH * 2)) {
      if (b < limit && out.length < SLUG_LENGTH) out += SLUG_ALPHABET[b % SLUG_ALPHABET.length];
    }
  }
  return out;
}

/** An empty note is no note. Null when over the limit or containing control/bidi/zero-width characters. */
export function cleanNote(note: string | undefined): { note: string | null } | null {
  if (note === undefined) return { note: null };
  const n = cleanText(note, NOTE_MAX);
  if (n === null) return null;
  return { note: n === "" ? null : n };
}

/** "@Bob", " bob " and "BOB" all name `bob`. Null when malformed. */
const usernameOf = (raw: string): string | null => {
  const u = validateUsername(raw.trim().replace(/^@/, ""));
  return u.ok ? u.username : null;
};

/**
 * Creates a payment link. With `requestFrom` (a Settle username) it is a request addressed to that person: it
 * needs an amount, cannot be to yourself, and is capped at 20 open per requester and 3 per Lagos day to the same
 * person (RATE_LIMITED, nothing created). The person is notified once (outbox key `link:{id}`, payload the link id
 * only: the worker reads the name when it sends).
 */
export async function createLink(
  deps: LinkDeps,
  userId: string,
  i: { amount?: Usd; note?: string; expiresAt?: Date; requestFrom?: string },
): Promise<Outcome<{ linkId: string; slug: string }>> {
  if (i.amount !== undefined && i.amount < MIN_PAYMENT) return rejected("VALIDATION", "Amount must be at least $1");
  if (i.amount !== undefined && i.amount % CENT !== 0n) return rejected("VALIDATION", "Amounts are in whole cents");
  const n = cleanNote(i.note);
  if (!n) return rejected("VALIDATION", `Note must be at most ${NOTE_MAX} characters, with no control or invisible characters`);
  const now = deps.clock.now();
  if (i.expiresAt !== undefined && !(i.expiresAt.getTime() > now.getTime())) {
    return rejected("VALIDATION", "Expiry must be in the future");
  }
  // The default link (the username page) is not stored: a stored link must say something.
  if (i.amount === undefined && n.note === null && i.expiresAt === undefined) {
    return rejected("VALIDATION", "Add an amount, a note or an expiry");
  }

  let requestedFrom: string | null = null;
  let requesteeName = "";
  if (i.requestFrom !== undefined) {
    if (i.amount === undefined) return rejected("VALIDATION", "A request needs an amount");
    const username = usernameOf(i.requestFrom);
    const who = username ? await deps.uow.run((r) => r.links.findRequestee(username)) : null;
    if (!who) return rejected("VALIDATION", "There is no one on Settle with that username");
    if (who.userId === userId) return rejected("VALIDATION", "You can't request money from yourself");
    requestedFrom = who.userId;
    requesteeName = who.displayName;
  }

  for (let attempt = 0; attempt < SLUG_ATTEMPTS; attempt++) {
    const id = newId();
    const slug = newSlug(deps.random);
    const created = await deps.uow.run(async (r) => {
      if (requestedFrom !== null) {
        // Serialised per requester, so two at once cannot both take the last slot.
        await r.links.lockRequests(userId);
        if ((await r.links.countOpenRequests(userId, now)) >= OPEN_REQUESTS_MAX) return "cap" as const;
        if ((await r.links.countRequestsTo(userId, requestedFrom, lagosDayStart(now))) >= REQUESTS_PER_PAIR_PER_DAY) return "pair" as const;
      }
      const inserted = await r.links.insertLink({
        id,
        userId,
        slug,
        amount: i.amount ?? null,
        note: n.note,
        expiresAt: i.expiresAt ? new Date(i.expiresAt) : null,
        status: "open",
        requestedFrom,
        createdAt: now,
      });
      if (!inserted) return "slug" as const;
      if (requestedFrom !== null) {
        await r.outbox.enqueue({ topic: REQUEST_TOPIC, key: `link:${id}`, payload: { linkId: id }, availableAt: now });
        await enqueuePush(r, { event: "request", userId: requestedFrom, subjectId: id, now });
      }
      return "created" as const;
    });
    if (created === "cap") return rejected("VALIDATION", `You have ${OPEN_REQUESTS_MAX} open requests. Close one to make another`);
    if (created === "pair") return rejected("RATE_LIMITED", `You've asked ${requesteeName} a few times today. Nothing was changed. Try again tomorrow.`);
    if (created === "created") return ok({ linkId: id, slug });
  }
  return rejected("CONFLICT", "Could not allocate a link. Try again.");
}

export type RequestStatus = "waiting" | "paid" | "expired" | "closed";
export type Requests = {
  sent: Array<{
    id: string;
    slug: string | null;
    amount: Usd;
    note: string | null;
    expiresAt: Date | null;
    status: RequestStatus;
    requestedFrom: { username: string; displayName: string } | null;
    paidAt: Date | null;
  }>;
  forYou: Array<{ id: string; from: { username: string; displayName: string }; amount: Usd; note: string | null; expiresAt: Date | null }>;
};

/**
 * The person's requests: ones they made (`sent`, each with a status) and ones made of them that are still open,
 * unexpired and not dismissed (`forYou`). "paid" is the link having been marked paid; "closed" is the owner closing it.
 */
export async function listRequests(deps: Pick<LinkDeps, "uow" | "clock">, userId: string): Promise<Requests> {
  const now = deps.clock.now();
  const { sent, forYou } = await deps.uow.run(async (r) => ({ sent: await r.links.listSentRequests(userId), forYou: await r.links.listForYou(userId, now) }));
  return {
    sent: sent.flatMap((l) => {
      if (l.amount === null) return [];
      const expired = l.expiresAt !== null && l.expiresAt.getTime() <= now.getTime();
      const status: RequestStatus = l.status === "paid" ? "paid" : l.status === "closed" ? "closed" : expired ? "expired" : "waiting";
      return [{ id: l.id, slug: l.slug, amount: l.amount, note: l.note, expiresAt: l.expiresAt, status, requestedFrom: l.requestee, paidAt: l.paidAt }];
    }),
    forYou,
  };
}

/** Hides a request from the requested user's "For you". Only that user can; the link stays payable. */
export async function dismissRequest(deps: Pick<LinkDeps, "uow" | "clock">, userId: string, linkId: string): Promise<Outcome<null>> {
  if (!isId(linkId)) return rejected("NOT_FOUND", "Request not found");
  const done = await deps.uow.run((r) => r.links.dismissRequest(userId, linkId, deps.clock.now()));
  return done ? ok(null) : rejected("NOT_FOUND", "Request not found");
}

export function listLinks(deps: Pick<LinkDeps, "uow">, userId: string): Promise<PaymentLink[]> {
  return deps.uow.run((r) => r.links.listLinks(userId));
}

export async function closeLink(deps: Pick<LinkDeps, "uow">, userId: string, linkId: string): Promise<Outcome<null>> {
  if (!isId(linkId)) return rejected("NOT_FOUND", "Link not found");
  const res = await deps.uow.run((r) => r.links.closeLink(userId, linkId));
  if (res === "not_found") return rejected("NOT_FOUND", "Link not found");
  if (res === "not_open") return rejected("CONFLICT", "This link has already been paid");
  return ok(null);
}
