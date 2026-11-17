import { notFound } from "next/navigation";
import { PayPage } from "../../../components/PayPage";
import { getLink, getProfile } from "../../../lib/server";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  const p = await getProfile(username).catch(() => null);
  return p ? { title: `Pay ${p.displayName}`, description: `Pay ${p.displayName} on Settle.` } : { title: "Settle" };
}

export default async function Page({ params }: { params: Promise<{ username: string; slug: string }> }) {
  const { username, slug } = await params;
  const [profile, link] = await Promise.all([getProfile(username), getLink(username, slug)]);
  if (!profile || !link) notFound();
  return <PayPage profile={profile} link={link} slug={slug} now={Date.now()} />;
}
