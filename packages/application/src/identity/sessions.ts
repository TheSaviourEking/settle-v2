import { sha256Hex } from "./crypto.js";
import type { IdentityDeps } from "./codes.js";

export async function resolveSession(
  deps: Pick<IdentityDeps, "uow" | "clock">,
  token: string,
): Promise<{ userId: string; sessionId: string } | null> {
  if (!token) return null;
  const now = deps.clock.now();
  return deps.uow.run((r) => r.identity.findSession(sha256Hex(token), now));
}

export async function revokeSession(deps: Pick<IdentityDeps, "uow" | "clock">, sessionId: string): Promise<void> {
  const now = deps.clock.now();
  await deps.uow.run((r) => r.identity.revokeSession(sessionId, now));
}
