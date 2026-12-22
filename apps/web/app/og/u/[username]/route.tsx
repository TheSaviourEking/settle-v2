import { personCard, PLAIN } from "../../../../lib/meta";
import { ogResponse } from "../../../../lib/og";
import { USERNAME_PATH } from "../../../../lib/pay";
import { getProfile } from "../../../../lib/server";

export const dynamic = "force-dynamic";

/** The person's preview picture. The query (`?v=`) only tells one version of it from another and is never read. */
export async function GET(_request: Request, { params }: { params: Promise<{ username: string }> }): Promise<Response> {
  const { username } = await params;
  return ogResponse(async (signal) => {
    // Nobody can take "settle": it is the site's own card, used by the public pages.
    if (username === "settle") return PLAIN;
    if (!USERNAME_PATH.test(username)) return null;
    const profile = await getProfile(username, signal);
    return profile && personCard(profile);
  });
}
