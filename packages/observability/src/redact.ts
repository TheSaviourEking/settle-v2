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
const QUERY_VALUES_KEY = /^(params|parameters|args)$/;
const MAX_DEPTH = 12;

const HEX_64 = /(?<![0-9a-fA-F])(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/g;
const EMAIL = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const NG_PHONE = /(?<![\d+])(?:\+234|0)[789][01]\d[\s-]?\d{3}[\s-]?(\d{4})(?!\d)/g;
/** A bare 10-digit run (a NUBAN account number). Digits inside hex or other identifiers are left alone. */
const NUBAN = /(?<![0-9A-Za-z])\d{6}(\d{4})(?![0-9A-Za-z])/g;
/** A bare 11-digit run (a BVN or NIN). Nigerian phone numbers are masked first, by NG_PHONE. */
const NATIONAL_ID = /(?<![0-9A-Za-z])\d{7}(\d{4})(?![0-9A-Za-z])/g;

/**
 * A failed query's message ends with every value it was given (`params: …`), and the database's own words can quote
 * them too. No pattern can tell a name or a key from other text, so everything from the values on is cut; the query
 * itself and what went wrong are kept. The escaped form is the same text inside a JSON string.
 */
const QUERY_PARAMS = /((?:\r?\n|\\n)(?:[ \t]|\\t)*)params:[\s\S]*$/;
/** `Key (columns)=(values) already exists.`: the columns stay, the values go. A value may hold anything, ")" too. */
const KEY_VALUES = /\b([Kk]ey \([^=\n]*?\))=\(([\s\S]*)/;
const KEY_ENDING = /\) (already exists|is not present in table "[^"\n]*"|is still referenced from table "[^"\n]*")\.?$/;
const FAILING_ROW = /(Failing row contains )\([\s\S]*/;
/** The value a database could not read. The quote may be escaped, as inside a JSON string. */
const BAD_INPUT = /((?:invalid input (?:syntax|value) for [^:\n]*|date\/time field value out of range|malformed [a-z]+ literal): )(\\?")[\s\S]*\2/;
const OUT_OF_RANGE = /(\bvalue )(\\?")[\s\S]*\2(?= is out of range)/;

function cutDatabaseValues(s: string): string {
  return s
    .replace(QUERY_PARAMS, "$1params: [redacted]")
    .replace(KEY_VALUES, (_all, key: string, rest: string) => `${key}=([redacted]${KEY_ENDING.exec(rest)?.[0] ?? ")"}`)
    .replace(FAILING_ROW, "$1([redacted])")
    .replace(BAD_INPUT, "$1$2[redacted]$2")
    .replace(OUT_OF_RANGE, "$1$2[redacted]$2");
}

const NAME_BEFORE = /\b(?:table|column|relation|constraint|index|sequence|schema|view|function|trigger|type) $/;
const NAME = /^"[A-Za-z0-9_.$]+"/;

/**
 * A database error's own message: a quoted word is kept only as the name of a table, column, constraint or the like.
 * From the first other quote to the last one is a value, whatever it holds.
 */
function cutQuotedValues(message: string): string {
  let at = message.indexOf('"');
  while (at !== -1) {
    const name = NAME_BEFORE.test(message.slice(0, at)) ? NAME.exec(message.slice(at)) : null;
    if (!name) {
      const last = message.lastIndexOf('"');
      return `${message.slice(0, at)}"${REDACTED}"${last === at ? "" : message.slice(last + 1)}`;
    }
    at = message.indexOf('"', at + name[0].length);
  }
  return message;
}

function redactString(s: string): string {
  return cutDatabaseValues(s)
    .replace(HEX_64, "[redacted-hex]")
    .replace(EMAIL, "$1***@$2")
    .replace(NG_PHONE, "+234******$1")
    .replace(NUBAN, "******$1")
    .replace(NATIONAL_ID, "*******$1");
}

/** A database error's own fields that can quote any value it was given, in words no pattern can pick apart. */
const DATABASE_QUOTES_KEY = /^(detail|where|hint|internal_?query)$/i;

/** An error from the database driver, as thrown or as flattened into a plain object. */
function isDatabaseError(v: object): boolean {
  const e = v as { name?: unknown; severity?: unknown; severity_local?: unknown };
  return e.name === "PostgresError" || typeof e.severity === "string" || typeof e.severity_local === "string";
}

/** An error's code says what went wrong. A database's is five characters that must survive the sign-in code rule. */
const errorCode = (e: object, code: unknown, seen: Set<object>, depth: number): unknown =>
  isDatabaseError(e) && typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : redactEntry("code", code, seen, depth);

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
      const out: Record<string, unknown> = { name: value.name, message: redactString(isDatabaseError(value) ? cutQuotedValues(value.message) : value.message) };
      const code = (value as { code?: unknown }).code;
      if (code !== undefined) out["code"] = errorCode(value, code, seen, depth + 1);
      if (value.cause !== undefined) out["cause"] = redactValue(value.cause, seen, depth + 1);
      return out;
    }
    const out: Record<string, unknown> = {};
    // A query error turned into a plain object (Sentry does this to an error passed as context) carries its values
    // as a list beside the query.
    const isQuery = typeof (value as { query?: unknown }).query === "string";
    const isDatabase = isDatabaseError(value);
    for (const k of Object.keys(value)) {
      let v: unknown;
      try {
        v = (value as Record<string, unknown>)[k];
      } catch {
        out[k] = UNREDACTABLE;
        continue;
      }
      if ((isQuery && QUERY_VALUES_KEY.test(k)) || (isDatabase && DATABASE_QUOTES_KEY.test(k) && v !== undefined)) out[k] = REDACTED;
      else if (isDatabase && k === "message" && typeof v === "string") out[k] = redactString(cutQuotedValues(v));
      else out[k] = k === "code" ? errorCode(value, v, seen, depth + 1) : redactEntry(k, v, seen, depth + 1);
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
