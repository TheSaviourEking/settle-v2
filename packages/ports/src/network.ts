/** Codes the runtime uses only while finding or opening a connection: the name was not found, or nobody answered it. */
const BEFORE_CONNECTING: ReadonlySet<string> = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]);

type NetworkError = { code?: unknown; syscall?: unknown; cause?: unknown; errors?: unknown };

/**
 * Whether a failed request never had a connection, so nothing of it was sent: a refused connection, a DNS failure or
 * a connect that timed out, as `fetch` (in `cause`) or an http client throws them. Anything else (a reset, a deadline
 * of ours, an error with no code) may have been sent, and is false. Several addresses tried count when all of them failed so.
 */
export function neverConnected(e: unknown, depth = 0): boolean {
  if (typeof e !== "object" || e === null || depth > 4) return false;
  const { code, syscall, cause, errors } = e as NetworkError;
  if (Array.isArray(errors) && errors.length > 0) return errors.every((x) => neverConnected(x, depth + 1));
  if (syscall === "connect" || (typeof code === "string" && BEFORE_CONNECTING.has(code))) return true;
  return cause !== undefined && neverConnected(cause, depth + 1);
}
