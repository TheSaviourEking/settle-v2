const REDACTED = "[redacted]";
const UNREDACTABLE = "[unredactable]";
const SECRET_KEY = /(private_?key|secret|token|password|pepper|api_?key|authorization|cookie|pem|signature)/i;
/** `code` also names harmless things (error codes, bank codes): redact it only when the value is a sign-in code. */
const CODE_KEY = /code/i;
const SIGN_IN_CODE = /^\d{4,8}$/;
const ACCOUNT_KEY = /^account_?number$/i;
/** A BVN or NIN under its own key: masked to the last four like an account number, even as a JSON number. */
const NATIONAL_ID_KEY = /^(bvn|nin|id_?number)$/i;
/** A bare `number` key carries an ID beside its `kind`: masked only when it is 11 digits, so counts stay readable. */
const NUMBER_KEY = /^number$/i;
const TX_HASH_KEY = /^tx_?hash$/i;
const MAX_DEPTH = 12;

const HEX_64 = /(?<![0-9a-fA-F])(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/g;
const EMAIL = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const NG_PHONE = /(?<![\d+])(?:\+234|0)[789][01]\d[\s-]?\d{3}[\s-]?(\d{4})(?!\d)/g;
/** A bare 10-digit run (a NUBAN account number). Digits inside hex or other identifiers are left alone. */
const NUBAN = /(?<![0-9A-Za-z])\d{6}(\d{4})(?![0-9A-Za-z])/g;
/** A bare 11-digit run (a BVN or NIN). Nigerian phone numbers are masked first, by NG_PHONE. */
const NATIONAL_ID = /(?<![0-9A-Za-z])\d{7}(\d{4})(?![0-9A-Za-z])/g;

function redactString(s: string): string {
  return s
    .replace(HEX_64, "[redacted-hex]")
    .replace(EMAIL, "$1***@$2")
    .replace(NG_PHONE, "+234******$1")
    .replace(NUBAN, "******$1")
    .replace(NATIONAL_ID, "*******$1");
}

const isSecretHandoff = (v: object): boolean => "reveal" in v && typeof (v as { reveal: unknown }).reveal === "function";

/** Never throws: an Invalid Date, a throwing getter or a hostile Proxy yields "[unredactable]" for that value. */
function redactValue(value: unknown, seen: Set<object>, depth: number): unknown {
  try {
    return redactUnsafe(value, seen, depth);
  } catch {
    return UNREDACTABLE;
  }
}

function redactUnsafe(value: unknown, seen: Set<object>, depth: number): unknown {
  if (typeof value === "string") return redactString(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function") return "[function]";
  if (typeof value === "symbol") return value.toString();
  if (value === null || typeof value !== "object") return value;
  if (isSecretHandoff(value)) return "[secret]";
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) return "[circular]";
  if (depth >= MAX_DEPTH) return "[truncated]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => redactValue(v, seen, depth + 1));
    if (value instanceof Error) {
      const out: Record<string, unknown> = { name: value.name, message: redactString(value.message) };
      if (value.cause !== undefined) out["cause"] = redactValue(value.cause, seen, depth + 1);
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value)) {
      let v: unknown;
      try {
        v = (value as Record<string, unknown>)[k];
      } catch {
        out[k] = UNREDACTABLE;
        continue;
      }
      out[k] = redactEntry(k, v, seen, depth + 1);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function redactEntry(key: string, v: unknown, seen: Set<object>, depth: number): unknown {
  if (SECRET_KEY.test(key)) return REDACTED;
  if (ACCOUNT_KEY.test(key)) return typeof v === "string" || typeof v === "number" ? `******${String(v).slice(-4)}` : REDACTED;
  if (NATIONAL_ID_KEY.test(key)) return typeof v === "string" || typeof v === "number" ? `*******${String(v).slice(-4)}` : REDACTED;
  if (NUMBER_KEY.test(key) && (typeof v === "string" || typeof v === "number") && /^\d{11}$/.test(String(v))) return `*******${String(v).slice(-4)}`;
  if (CODE_KEY.test(key) && (typeof v === "string" || typeof v === "number") && SIGN_IN_CODE.test(String(v))) return REDACTED;
  if (TX_HASH_KEY.test(key) && typeof v === "string") return v;
  return redactValue(v, seen, depth);
}

/** Returns a copy with secrets, contact details and key-shaped hex removed. Never throws, never mutates. */
export function redact(value: unknown): unknown {
  return redactValue(value, new Set(), 0);
}
