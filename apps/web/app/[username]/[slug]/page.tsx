import { notFound } from "next/navigation";
import { PayPage } from "../../../components/PayPage";
import { centsToMicros } from "../../../lib/money";
import { prefillNote, SLUG_PATH, USERNAME_PATH } from "../../../lib/pay";
import { getLink, getProfile } from "../../../lib/server";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  const p = USERNAME_PATH.test(username) ? await getProfile(username).catch(() => null) : null;
  return p ? { title: `Pay ${p.displayName}`, description: `Pay ${p.displayName} on Settle.` } : { title: "Settle" };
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
