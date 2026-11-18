import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";

/**
 * Application-level encryption for PII columns (ADR 0009). `seal` is randomized AES-256-GCM;
 * `index` is a deterministic blind index (HMAC-SHA256) for equality lookups and uniqueness.
 */
export interface FieldCipher {
  /** `field` names the column (e.g. "bank_accounts.account_number"); it is bound as AAD, so the value opens only under the same label. */
  seal(plain: string, field: string): string;
  open(sealed: string, field: string): string;
  index(plain: string): string;
  last4(plain: string): string;
}

export type FieldKeys = {
  /** Key id new values are sealed under. */
  current: string;
  /** 32-byte keys by id. Old ids stay loaded so their values still open. */
  keys: Record<string, Buffer>;
  /**
   * Key ids in PII_KEYS order. The blind index uses the first. Defaults to `Object.keys(keys)`,
   * which keeps insertion order only for ids that are not integer-like ("1", "2" are reordered).
   */
  order?: readonly string[];
};

export class UnknownKeyId extends Error {
  constructor(readonly keyId: string) {
    super(`Sealed value uses key id ${keyId}, which is not loaded (PII_KEYS)`);
    this.name = "UnknownKeyId";
  }
}

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const B64URL = /^[A-Za-z0-9_-]*$/;

/** AES-GCM additional data: the format version, the key id and the field label. */
const aad = (keyId: string, field: string): Buffer => Buffer.from(`${VERSION}.${keyId}.${field}`, "utf8");

const subkey = (key: Buffer, info: string): Buffer => Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), info, 32));

export function createFieldCipher(k: FieldKeys): FieldCipher {
  const ids = k.order ?? Object.keys(k.keys);
  const sealing = new Map<string, Buffer>();
  for (const [id, key] of Object.entries(k.keys)) {
    if (!id || id.includes(".")) throw new Error(`PII key id "${id}" must be non-empty and contain no "."`);
    if (key.length !== 32) throw new Error(`PII key ${id} must be 32 bytes`);
    sealing.set(id, subkey(key, "settle/seal/v1"));
  }
  const currentKey = sealing.get(k.current);
  if (!currentKey) throw new Error(`PII key current id "${k.current}" is not among the loaded keys`);
  const first = ids[0];
  const firstKey = first === undefined ? undefined : k.keys[first];
  if (!firstKey || ids.length !== sealing.size || new Set(ids).size !== sealing.size || !ids.every((id) => sealing.has(id))) {
    throw new Error("PII key order must list every loaded key id exactly once");
  }
  // The blind index never follows `current`: rotating the sealing key must not change lookups.
  const indexKey = subkey(firstKey, "settle/bidx/v1");

  return {
    seal(plain, field) {
      const iv = randomBytes(IV_BYTES);
      const c = createCipheriv("aes-256-gcm", currentKey, iv);
      c.setAAD(aad(k.current, field));
      const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
      return [VERSION, k.current, iv.toString("base64url"), ct.toString("base64url"), c.getAuthTag().toString("base64url")].join(".");
    },

    open(sealed, field) {
      const parts = sealed.split(".");
      if (parts.length !== 5 || parts[0] !== VERSION || !parts.slice(2).every((p) => B64URL.test(p))) {
        throw new Error("Malformed sealed value");
      }
      const [, keyId, ivB64, ctB64, tagB64] = parts as [string, string, string, string, string];
      const key = sealing.get(keyId);
      if (!key) throw new UnknownKeyId(keyId);
      const iv = Buffer.from(ivB64, "base64url");
      const tag = Buffer.from(tagB64, "base64url");
      if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error("Malformed sealed value");
      const d = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
      d.setAAD(aad(keyId, field));
      d.setAuthTag(tag);
      return Buffer.concat([d.update(Buffer.from(ctB64, "base64url")), d.final()]).toString("utf8");
    },

    index: (plain) => createHmac("sha256", indexKey).update(plain, "utf8").digest("hex"),

    last4: (plain) => plain.slice(-4),
  };
}

/**
 * A fixed, publicly known key for SETTLE_ENV=local|ci only, when PII_KEYS is unset. It protects
 * nothing; it exists so dev databases stay readable across restarts. Never use it elsewhere.
 */
function devFieldCipher(): FieldCipher {
  return createFieldCipher({ current: "dev", keys: { dev: subkey(Buffer.from("settle-dev-only-not-a-secret"), "settle/dev/v1") } });
}

/**
 * The composition roots' cipher: PII_KEYS when set. Without them only SETTLE_ENV=local|ci fall
 * back to the public dev key (loadEnv already requires PII_KEYS on staging and production).
 */
export function fieldCipherForEnv(env: { settleEnv: string; piiKeys: FieldKeys }): FieldCipher {
  if (env.piiKeys.current) return createFieldCipher(env.piiKeys);
  if (env.settleEnv === "local" || env.settleEnv === "ci") return devFieldCipher();
  throw new Error(`PII_KEYS and PII_KEY_CURRENT are required when SETTLE_ENV=${env.settleEnv}`);
}
