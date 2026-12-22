import type { Metadata } from "next";
import { createHash } from "node:crypto";
import { payerInSentence } from "./copy";
import { toUsd } from "./money";
import { linkState, receiptDate } from "./pay";
import type { PublicLink, PublicProfile, Receipt } from "./server";
import { amountText } from "@settle/ui";

/**
 * Link previews. A preview says only what the page itself shows: the query of a payment link (`?amount`, `?note`) never
 * reaches a tag or a picture, so nobody can edit an address into a card that asks for money nobody asked for.
 */

/** The public site's address, for previews: SITE_ORIGIN, else WEB_ORIGIN, else "". Read when asked, never at build. */
export function siteOrigin(env: Record<string, string | undefined>): string {
  for (const value of [env["SITE_ORIGIN"], env["WEB_ORIGIN"]]) {
    try {
      if (value) return new URL(value).origin;
    } catch {
      // Not an address: try the next.
    }
  }
  return "";
}

/** What one preview picture shows. Its `?v=` is worked out from this and nothing else. */
export type Card =
  | { kind: "plain" }
  | { kind: "person"; username: string; name: string }
  | { kind: "link"; username: string; name: string; amount: string; label: string | null }
  | { kind: "receipt"; serial: string; amount: string; payer: string; username: string; name: string; date: string };

export const PLAIN: Card = { kind: "plain" };

export const personCard = (p: PublicProfile): Card => ({ kind: "person", username: p.username, name: p.displayName });

/** Only an open link with its own amount has a card of its own; any other gets the person's. */
export function linkCard(p: PublicProfile, link: PublicLink, now: number): Card {
  if (link.amount === null || linkState(link, now) !== "open") return personCard(p);
  return { kind: "link", username: p.username, name: p.displayName, amount: amountText(toUsd(link.amount)), label: link.note?.trim() || null };
}

export const receiptCard = (r: Receipt): Card => ({
  kind: "receipt",
  serial: r.serial,
  amount: amountText(toUsd(r.amount)),
  payer: payerInSentence(r.payerName),
  username: r.recipient.username,
  name: r.recipient.displayName,
  date: receiptDate(r.createdAt).split(",")[0] ?? "",
});

export const firstWord = (name: string): string => name.trim().split(/\s+/)[0] ?? "";

const version = (card: Card): string => createHash("sha256").update(JSON.stringify(card)).digest("hex").slice(0, 12);

export function previewMeta(o: { title: string; description: string; image: string; alt: string; index: boolean }): Metadata {
  const { title, description } = o;
  const images = [{ url: o.image, width: 1200, height: 630, alt: o.alt, type: "image/png" }];
  return {
    title,
    description,
    openGraph: { type: "website", siteName: "Settle", title, description, images },
    twitter: { card: "summary_large_image", title, description, images },
    ...(o.index ? {} : { robots: { index: false } }),
  };
}

export const PLAIN_DESCRIPTION = "Get paid by anyone, anywhere. Keep it in dollars, or cash out in seconds.";

/**
 * The tags for a card. `verified` is the profile's `verifiedBank`; `slug` is the link's. A receipt is never indexed; a
 * payment page keeps what it has today.
 */
export function cardMeta(card: Card, o: { verified?: boolean; slug?: string } = {}): Metadata {
  switch (card.kind) {
    case "plain":
      return previewMeta({ title: "Settle", description: PLAIN_DESCRIPTION, image: `/og/u/settle?v=${version(card)}`, alt: "Settle", index: true });
    case "receipt": {
      const { serial, amount, payer, name, date } = card;
      return previewMeta({ title: `Receipt: ${amount} to ${name}`, description: `${payer} paid ${name} on ${date}. ${serial}.`, image: `/og/r/${serial}`, alt: `Receipt ${serial} with the payment's Mark`, index: false });
    }
    default: {
      const first = firstWord(card.name);
      const description = `${o.verified ? "Name and bank verified. " : ""}Pay from anywhere, ${first} gets dollars.`;
      if (card.kind === "person") {
        return previewMeta({ title: `Pay ${card.name}`, description, image: `/og/u/${card.username}?v=${version(card)}`, alt: `${card.name}'s Mark, with Pay ${first}`, index: true });
      }
      const what = card.label ? `${card.amount} for ${card.label}` : card.amount;
      return previewMeta({ title: `Pay ${card.name} ${what}`, description, image: `/og/l/${card.username}/${o.slug}?v=${version(card)}`, alt: `${what}, requested by ${card.name}`, index: true });
    }
  }
}
