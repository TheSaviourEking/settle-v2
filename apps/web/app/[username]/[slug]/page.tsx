import { notFound } from "next/navigation";
import { PayPage } from "../../../components/PayPage";
import { cardMeta, linkCard, PLAIN } from "../../../lib/meta";
import { centsToMicros } from "../../../lib/money";
import { prefillNote, SLUG_PATH, USERNAME_PATH } from "../../../lib/pay";
import { getLink, getProfile } from "../../../lib/server";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ username: string; slug: string }> }) {
  const { username, slug } = await params;
  if (!USERNAME_PATH.test(username) || !SLUG_PATH.test(slug)) return cardMeta(PLAIN);
  const [p, link] = await Promise.all([getProfile(username), getLink(username, slug)]).catch(() => [null, null] as const);
  // The query is not read here: a preview never takes anything from the address.
  return p && link ? cardMeta(linkCard(p, link, Date.now()), { verified: p.verifiedBank, slug }) : cardMeta(PLAIN);
}

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ username: string; slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { username, slug } = await params;
  // Checked before any fetch, so a crafted path segment never reaches the API.
  if (!USERNAME_PATH.test(username) || !SLUG_PATH.test(slug)) notFound();
  const q = await searchParams;
  const [profile, link] = await Promise.all([getProfile(username), getLink(username, slug)]);
  if (!profile || !link) notFound();
  const amount = typeof q["amount"] === "string" ? centsToMicros(q["amount"]) : undefined;
  const note = prefillNote(q["note"]);
  // A fixed-amount link ignores ?amount (PayForm shows the link's own amount).
  return <PayPage profile={profile} link={link} slug={slug} now={Date.now()} prefill={{ ...(amount ? { amount } : {}), ...(note ? { note } : {}) }} />;
}
