import { newId, ok, rejected, type Outcome, type Usd } from "@settle/contracts";
import { cleanText } from "./text.js";
import type { Clock, PaymentLink, RandomSource, UnitOfWork } from "@settle/ports";

export type LinkDeps = { uow: UnitOfWork; clock: Clock; random: RandomSource };

/** Lowercase base32 without the look-alikes i, l, o, 0, 1. */
export const SLUG_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
export const SLUG_LENGTH = 8;
export const MIN_PAYMENT: Usd = 1_000_000n as Usd;
/** One cent in micro-units. Payer-facing amounts are whole cents, so what a payer sends is what the intent says. */
export const CENT = 10_000n;
export const NOTE_MAX = 80;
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

export async function createLink(
  deps: LinkDeps,
  userId: string,
  i: { amount?: Usd; note?: string; expiresAt?: Date },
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

  for (let attempt = 0; attempt < SLUG_ATTEMPTS; attempt++) {
    const id = newId();
    const slug = newSlug(deps.random);
    const created = await deps.uow.run((r) =>
      r.links.insertLink({
        id,
        userId,
        slug,
        amount: i.amount ?? null,
        note: n.note,
        expiresAt: i.expiresAt ? new Date(i.expiresAt) : null,
        status: "open",
        createdAt: now,
      }),
    );
    if (created) return ok({ linkId: id, slug });
  }
  return rejected("CONFLICT", "Could not allocate a link. Try again.");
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
