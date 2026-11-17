/** Sign-up state that lives only for this tab's flow: sessionStorage, never localStorage. */
export interface SignupFlow {
  contact: string;
  ticket: string;
  bankCode?: string;
  bankName?: string;
  accountNumber?: string;
  accountName?: string;
}

const KEY = "settle.signup";

export function readFlow(): SignupFlow | undefined {
  try {
    const raw = sessionStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as SignupFlow) : undefined;
  } catch {
    return undefined;
  }
}

export function writeFlow(flow: SignupFlow): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(flow));
  } catch {
    /* storage unavailable: the flow restarts at the first step */
  }
}

export function clearFlow(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* nothing to clear */
  }
}

export const USERNAME_RE = /^[a-z][a-z0-9_]{2,19}$/;

export function usernameRule(v: string): string | undefined {
  if (v.length < 3) return "Use at least 3 characters.";
  if (!/^[a-z]/.test(v)) return "Start with a letter.";
  if (!USERNAME_RE.test(v)) return "Letters, numbers and underscores only, up to 20.";
  return undefined;
}
