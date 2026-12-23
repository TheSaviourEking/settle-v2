import { newId } from "@settle/contracts";
import type { RandomSource, Repos } from "@settle/ports";
import { sha256Hex } from "./crypto.js";
import { deviceToken } from "./devices.js";

const MIN = 60_000;
export const SESSION_TTL_MS = 30 * 24 * 60 * MIN;

type NewSession = {
  userId: string;
  userAgent: string;
  now: Date;
  device?: string | undefined;
  /** The link secret, from a caller that announces a new device: the notice's hash is stored with the session. */
  notMeTokenSecret?: string | undefined;
};

/**
 * Creates a session in the caller's transaction and returns the bearer secret (only its sha256 is stored). `device` is
 * the browser's own `settle_device` value: its hash is remembered for the person, and `seen` says whether it was
 * already (`recordDevice`). Only an ordinary sign-in acts on that; sign-up and recovery record it and say nothing.
 */
export async function openSession(
  r: Pick<Repos, "identity">,
  random: RandomSource,
  i: NewSession,
): Promise<{ token: string; sessionId: string; seen: "known" | "first" | "new" | undefined }> {
  const token = Buffer.from(random.bytes(32)).toString("base64url");
  const deviceSha256 = i.device === undefined ? undefined : sha256Hex(i.device);
  // The device first: of two sign-ins at once from one browser, the second waits here and is told it is known.
  const seen = deviceSha256 === undefined ? undefined : await r.identity.recordDevice(i.userId, deviceSha256, i.now);
  const sessionId = newId();
  const notMeSha256 = seen === "new" && i.notMeTokenSecret ? sha256Hex(deviceToken(i.notMeTokenSecret, sessionId)) : undefined;
  await r.identity.createSession({
    sessionId,
    notMeSha256,
    userId: i.userId,
    tokenSha256: sha256Hex(token),
    userAgent: i.userAgent,
    deviceSha256,
    now: i.now,
    expiresAt: new Date(i.now.getTime() + SESSION_TTL_MS),
  });
  return { token, sessionId, seen };
}

/** `openSession` for a caller that needs the secret only. */
export async function issueSession(r: Pick<Repos, "identity">, random: RandomSource, i: NewSession): Promise<string> {
  return (await openSession(r, random, i)).token;
}
