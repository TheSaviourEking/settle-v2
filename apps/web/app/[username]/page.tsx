import { notFound } from "next/navigation";
import { PayPage } from "../../components/PayPage";
import { dollarsToMicros } from "../../lib/money";
import { prefillNote } from "../../lib/pay";
import { getProfile } from "../../lib/server";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  const p = await getProfile(username).catch(() => null);
  return p ? { title: `Pay ${p.displayName}`, description: `Pay ${p.displayName} on Settle.` } : { title: "Settle" };
}

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ username: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { username } = await params;
  const q = await searchParams;
  const amount = typeof q["amount"] === "string" ? dollarsToMicros(q["amount"]) : undefined;
  const note = prefillNote(q["note"]);
  const profile = await getProfile(username);
  if (!profile) notFound();
  return <PayPage profile={profile} now={Date.now()} prefill={{ ...(amount ? { amount } : {}), ...(note ? { note } : {}) }} />;
}
