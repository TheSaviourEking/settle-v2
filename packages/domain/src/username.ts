const USERNAME = /^[a-z][a-z0-9_]{2,19}$/;

const RESERVED = new Set(
  "admin api app about check help legal login pay pricing privacy r security settle signin signup support terms www home links requests send cashout settings recover activity receipts me account wallet dashboard share statements".split(" "),
);

/** Lowercases, then enforces `^[a-z][a-z0-9_]{2,19}$` and the reserved list. No trimming: whitespace is invalid. */
export function validateUsername(raw: string): { ok: true; username: string } | { ok: false; code: "USERNAME_INVALID" } {
  const username = raw.toLowerCase();
  if (!USERNAME.test(username) || RESERVED.has(username)) return { ok: false, code: "USERNAME_INVALID" };
  return { ok: true, username };
}
