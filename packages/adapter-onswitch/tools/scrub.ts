/**
 * Builds the committed OnSwitch fixtures from recorded provider responses.
 *
 *   node tools/scrub.ts <probe-dir>      (probe-dir holds the raw `r/` recordings; never committed)
 *
 * Every identifying value (names, account numbers, emails, phones, BVN-like digit runs, private keys,
 * wallet ids, addresses, tx hashes, references) is replaced by a deterministic fake derived from a hash
 * of the original, so the same input always scrubs to the same output and cross-references survive.
 * Structure, field names, amounts, asset ids and public token contracts are kept. The webhook body is
 * re-signed with the test key over the exact bytes written.
 */
import { createHash, createHmac } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const TEST_KEY = "test_key";
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "fixtures");

/** Public token contracts are not identifying and carry meaning, so they pass through. */
const PUBLIC_TOKENS = new Set([
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  "epjfwdd5aufqssqem2qn1xzybapc8g4wegggkzwytdt1v",
]);
const NAME_KEYS = new Set(["account_name", "holder_name", "first_name", "last_name", "full_name", "business_name"]);
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE = /\+\d[\d\s-]{7,14}\d/g;
const LONG_DIGITS = /\d{10,}/g;

const digest = (kind: string, value: string): Buffer => createHash("sha256").update(`${kind}\0${value}`).digest();
const hex = (kind: string, v: string, n: number): string => digest(kind, v).toString("hex").repeat(2).slice(0, n);
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const base58 = (v: string, n: number): string => {
  const d = digest("b58", v);
  return Array.from({ length: n }, (_, i) => B58[(d[i % 32]! + i) % 58]).join("");
};
const digits = (v: string, n: number): string => {
  const d = digest("digits", v);
  return Array.from({ length: n }, (_, i) => String(d[i % 32]! % 10)).join("");
};

function fakeAddress(v: string): string {
  const h = hex("addr", v.toLowerCase(), 40);
  const mixed = /[A-F]/.test(v.slice(2)) && /[a-f]/.test(v.slice(2));
  const d = digest("case", v.toLowerCase());
  // Keep mixed-case inputs mixed-case (EVM checksum style) so normalisation stays exercised.
  return "0x" + (mixed ? [...h].map((c, i) => ((d[i % 32]! >> (i % 8)) & 1 ? c.toUpperCase() : c)).join("") : h);
}

function scrubString(key: string | undefined, s: string): string {
  if (key === "token" && PUBLIC_TOKENS.has(s.toLowerCase())) return s;
  if (key === "private_key") return `0x${hex("pk", s, 64)}`;
  if (key !== undefined && NAME_KEYS.has(key)) return `Test Person ${hex("name", s, 4).toUpperCase()}`;
  if (key === "name") return s.replace(/^Wallet for .+$/, `Wallet for user_${hex("name", s, 6)}`);
  if (key === "account_number") return digits(s, s.length);
  if (/^0x[0-9a-fA-F]{64}$/.test(s)) return `0x${hex("tx", s.toLowerCase(), 64)}`;
  if (/^0x[0-9a-fA-F]{40}$/.test(s)) return fakeAddress(s);
  if (/^[0-9a-f]{24}$/.test(s)) return hex("id", s, 24);
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)) {
    const h = hex("uuid", s, 32);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s) && !/^\d+$/.test(s)) return base58(s, s.length);
  if (/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(s)) return base58(s, s.length); // solana signature
  return s
    // Hashes and addresses embedded in longer strings (e.g. explorer URLs), in a single pass.
    .replace(/0x(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{40})(?![0-9a-fA-F])/g, (m) =>
      m.length === 66 ? `0x${hex("tx", m.toLowerCase(), 64)}` : fakeAddress(m),
    )
    .replace(EMAIL, (m) => `user_${hex("email", m, 6)}@example.test`)
    .replace(PHONE, (m) => `+000${digits(m, 9)}`)
    .replace(LONG_DIGITS, (m) => digits(m, m.length));
}

export function scrub(value: unknown, key?: string): unknown {
  if (typeof value === "string") return scrubString(key, value);
  if (Array.isArray(value)) return value.map((v) => scrub(v, key));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v, k)]));
  }
  return value;
}

const write = (name: string, body: string): void => {
  mkdirSync(FIXTURES, { recursive: true });
  writeFileSync(join(FIXTURES, name), body);
};
const writeJson = (name: string, v: unknown): void => write(name, JSON.stringify(scrub(v), null, 2) + "\n");

/**
 * Adopt-by-name fixtures (`GET /wallets?name=`, `GET /wallet/{id}`, `POST /wallet/export`). None of these
 * were recorded: listing is account-wide and export is never run against live wallets. They are the
 * documented shapes built around a recorded (or already synthetic) wallet object, then scrubbed, so every
 * id, address and key in them is a hash-derived fake. The list uses the `data.data` page wrapper the
 * webhook history returns; the adapter also accepts a bare array.
 */
export function writeWalletLookupFixtures(w: { timestamp: string; data: Record<string, unknown> }): void {
  const { private_key: _drop, ...wallet } = w.data;
  const named = { ...wallet, name: "settle-0192f0a0-0000-7000-8000-000000000001" };
  writeJson("wallets_list.json", {
    success: true,
    message: "Wallets fetched successfully",
    timestamp: w.timestamp,
    data: { data: [named], page: 1, limit: 20, total: 1 },
  });
  writeJson("wallet_get.json", { success: true, message: "Wallet fetched successfully", timestamp: w.timestamp, data: named });
  writeJson("wallet_export.json", {
    success: true,
    message: "Wallet exported successfully",
    timestamp: w.timestamp,
    data: { id: wallet["id"], private_key: "documented-shape-only-so-this-is-replaced-by-scrub" },
  });
}

function main(probeDir: string): void {
  const rec = (f: string): any => JSON.parse(readFileSync(join(probeDir, f), "utf8"));

  writeJson("institutions.json", rec("inst_ng.json"));
  writeJson("balance.json", rec("wal_bal.json"));
  writeJson("lookup_failed.json", { success: false, message: "Failed to lookup bank account", timestamp: "2026-11-16T12:57:12.892Z", data: null });
  // Account number and name are invented here (the lookup success shape is documented, not recorded).
  writeJson("lookup_ok.json", {
    success: true,
    message: "Institution lookup successful",
    timestamp: "2026-11-16T12:57:12.892Z",
    data: { bank_code: "000013", account_number: "0000000001", account_name: "Ada Example" },
  });
  const w = rec("wal.json");
  // Sandbox cannot create wallets, so the success shape is the recorded wallet object plus the documented private_key.
  writeJson("wallet_create.json", {
    success: true,
    message: "Wallet created successfully",
    timestamp: w.timestamp,
    data: { ...w.data, private_key: "recorded-shapes-have-no-key-so-this-is-replaced-by-scrub" },
  });

  writeWalletLookupFixtures(w);

  const hist = rec("wh_p1.json").data.data;
  const sign = (name: string, request: unknown): void => {
    // Pretty-printed on purpose: re-serialising it compactly changes the bytes, so only raw-byte HMAC verifies.
    const body = JSON.stringify(scrub(request), null, 1);
    write(`${name}.json`, body);
    write(`${name}.sig`, createHmac("sha256", TEST_KEY).update(body).digest("hex"));
  };
  sign("webhook_receive", hist[6].request);
  sign("webhook_payment", hist[1].request);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2];
  if (!dir) throw new Error("usage: node tools/scrub.ts <probe-dir>");
  main(dir);
}
