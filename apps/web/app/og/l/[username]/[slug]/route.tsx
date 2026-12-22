import { linkCard } from "../../../../../lib/meta";
import { ogResponse } from "../../../../../lib/og";
import { SLUG_PATH, USERNAME_PATH } from "../../../../../lib/pay";
import { getLink, getProfile } from "../../../../../lib/server";

export const dynamic = "force-dynamic";

/** A fixed-amount link's preview picture; a link that is no longer open gets the person's. */
export async function GET(_request: Request, { params }: { params: Promise<{ username: string; slug: string }> }): Promise<Response> {
  const { username, slug } = await params;
  return ogResponse(async (signal) => {
    if (!USERNAME_PATH.test(username) || !SLUG_PATH.test(slug)) return null;
    const [profile, link] = await Promise.all([getProfile(username, signal), getLink(username, slug, signal)]);
    return profile && link ? linkCard(profile, link, Date.now()) : null;
  });
}
