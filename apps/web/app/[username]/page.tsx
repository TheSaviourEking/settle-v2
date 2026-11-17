import { notFound } from "next/navigation";
import { PayPage } from "../../components/PayPage";
import { getProfile } from "../../lib/server";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  const p = await getProfile(username).catch(() => null);
  return p ? { title: `Pay ${p.displayName}`, description: `Pay ${p.displayName} on Settle.` } : { title: "Settle" };
}

export default async function Page({ params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  const profile = await getProfile(username);
  if (!profile) notFound();
  return <PayPage profile={profile} now={Date.now()} />;
}
