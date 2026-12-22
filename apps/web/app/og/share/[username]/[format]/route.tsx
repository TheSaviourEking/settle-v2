import { ogResponse } from "../../../../../lib/og";
import { USERNAME_PATH } from "../../../../../lib/pay";
import { getProfile } from "../../../../../lib/server";
import { PICTURE_SIZES, type PictureFormat } from "../../../../../lib/share";

export const dynamic = "force-dynamic";

const isFormat = (value: string): value is PictureFormat => Object.hasOwn(PICTURE_SIZES, value);

/**
 * A person's picture to save and post, square or story. It shows only public facts, so it answers for any username.
 * The query (`?v=`) only tells one version of it from another and is never read.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ username: string; format: string }> }): Promise<Response> {
  const { username, format } = await params;
  if (!isFormat(format)) return new Response(null, { status: 404 });
  return ogResponse(
    async (signal) => {
      if (!USERNAME_PATH.test(username)) return null;
      const profile = await getProfile(username, signal);
      return profile && { kind: "share", format, person: { username: profile.username, name: profile.displayName, verified: profile.verifiedBank } };
    },
    { kind: "share", format, person: null },
  );
}
