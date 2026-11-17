import type { RandomSource, Repos } from "@settle/ports";
import { sha256Hex } from "./crypto.js";

const MIN = 60_000;
export const SESSION_TTL_MS = 30 * 24 * 60 * MIN;

/** Creates a session in the caller's transaction and returns the bearer secret (only its sha256 is stored). */
export async function issueSession(
  r: Pick<Repos, "identity">,
  random: RandomSource,
  i: { userId: string; userAgent: string; now: Date },
): Promise<string> {
  const secret = Buffer.from(random.bytes(32)).toString("base64url");
  await r.identity.createSession({
    userId: i.userId,
    tokenSha256: sha256Hex(secret),
    userAgent: i.userAgent,
    now: i.now,
    expiresAt: new Date(i.now.getTime() + SESSION_TTL_MS),
  });
  return secret;
}
