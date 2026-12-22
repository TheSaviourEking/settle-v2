import { notFound } from "next/navigation";
import { PayPage } from "../../components/PayPage";
import { cardMeta, personCard, PLAIN } from "../../lib/meta";
import { centsToMicros } from "../../lib/money";
import { prefillNote, USERNAME_PATH } from "../../lib/pay";
import { getProfile } from "../../lib/server";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  const p = USERNAME_PATH.test(username) ? await getProfile(username).catch(() => null) : null;
  // The query is not read here: a preview never takes anything from the address.
  return p ? cardMeta(personCard(p), { verified: p.verifiedBank }) : cardMeta(PLAIN);
}

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ username: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { username } = await params;
  if (!USERNAME_PATH.test(username)) notFound();
  const q = await searchParams;
  const amount = typeof q["amount"] === "string" ? centsToMicros(q["amount"]) : undefined;
  const note = prefillNote(q["note"]);
  const profile = await getProfile(username);
  if (!profile) notFound();
  return <PayPage profile={profile} now={Date.now()} prefill={{ ...(amount ? { amount } : {}), ...(note ? { note } : {}) }} />;
}
