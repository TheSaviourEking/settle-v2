import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createFieldCipher, devFieldCipher, fieldCipherForEnv, UnknownKeyId } from "./fieldCipher.js";

const k1 = randomBytes(32);
const k2 = randomBytes(32);
const one = { current: "k1", keys: { k1 } };
/** Flips one bit in the base64url part `i` of a sealed value. */
const flip = (sealed: string, i: number): string => {
  const parts = sealed.split(".");
  const bytes = Buffer.from(parts[i] ?? "", "base64url");
  bytes[0] = (bytes[0] ?? 0) ^ 1;
  parts[i] = bytes.toString("base64url");
  return parts.join(".");
};
const SEALED = /^v1\.k1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/;

describe("createFieldCipher", () => {
  it("round trips, in the v1.{keyId}.{iv}.{ciphertext}.{tag} format", () => {
    const c = createFieldCipher(one);
    const sealed = c.seal("0123456789");
    expect(sealed).toMatch(SEALED);
    expect(sealed).not.toContain("0123456789");
    expect(c.open(sealed)).toBe("0123456789");
  });

  it("seals the same plaintext differently each time, with equal indexes", () => {
    const c = createFieldCipher(one);
    expect(c.seal("0123456789")).not.toBe(c.seal("0123456789"));
    expect(c.index("0123456789")).toBe(c.index("0123456789"));
    expect(c.index("0123456789")).toMatch(/^[0-9a-f]{64}$/);
    expect(c.index("0123456789")).not.toBe(c.index("0123456780"));
  });

  it("throws UnknownKeyId for a key id that isn't loaded", () => {
    const sealed = createFieldCipher({ current: "k2", keys: { k1, k2 } }).seal("0123456789");
    expect(() => createFieldCipher(one).open(sealed)).toThrow(UnknownKeyId);
  });

  it("throws on a tampered tag, ciphertext or malformed value", () => {
    const c = createFieldCipher(one);
    const sealed = c.seal("0123456789");
    expect(() => c.open(flip(sealed, 4))).toThrow();
    expect(() => c.open(flip(sealed, 3))).toThrow();
    expect(() => c.open(flip(sealed, 2))).toThrow();
    expect(() => c.open("0123456789")).toThrow();
    expect(() => c.open(sealed.replace(/^v1\./, "v2."))).toThrow();
  });

  it("opens values sealed under an old key id after current changes", () => {
    const sealed = createFieldCipher({ current: "k1", keys: { k1 } }).seal("0123456789");
    const rotated = createFieldCipher({ current: "k2", keys: { k1, k2 } });
    expect(rotated.open(sealed)).toBe("0123456789");
    expect(rotated.seal("0123456789").startsWith("v1.k2.")).toBe(true);
  });

  it("keeps the blind index on the first key in PII_KEYS order across rotation", () => {
    const before = createFieldCipher({ current: "k1", keys: { k1 } });
    const after = createFieldCipher({ current: "k2", keys: { k1, k2 } });
    expect(after.index("0123456789")).toBe(before.index("0123456789"));
    // An explicit order wins over object key order (integer-like ids are not kept in insertion order).
    const ordered = createFieldCipher({ current: "2", keys: { "2": k1, "1": k2 }, order: ["2", "1"] });
    expect(ordered.index("0123456789")).toBe(before.index("0123456789"));
  });

  it("derives the index and the sealing key from different subkeys", () => {
    const c = createFieldCipher(one);
    expect(c.index("0123456789")).not.toBe(k1.toString("hex"));
    expect(() => createFieldCipher({ current: "k1", keys: { k1: randomBytes(16) } })).toThrow(/32 bytes/);
    expect(() => createFieldCipher({ current: "k9", keys: { k1 } })).toThrow(/current/);
  });

  it("last4 returns the last four characters", () => {
    expect(createFieldCipher(one).last4("0123456789")).toBe("6789");
  });
});

describe("fieldCipherForEnv", () => {
  const none = { current: "", keys: {}, order: [] };
  it("uses PII_KEYS when set", () => {
    const sealed = fieldCipherForEnv({ settleEnv: "production", piiKeys: one }).seal("0123456789");
    expect(sealed.startsWith("v1.k1.")).toBe(true);
    expect(createFieldCipher(one).open(sealed)).toBe("0123456789");
  });
  it("falls back to the dev key only on local and ci", () => {
    for (const settleEnv of ["local", "ci"]) {
      expect(fieldCipherForEnv({ settleEnv, piiKeys: none }).index("0123456789")).toBe(devFieldCipher().index("0123456789"));
    }
    for (const settleEnv of ["staging", "production"]) {
      expect(() => fieldCipherForEnv({ settleEnv, piiKeys: none })).toThrow(/PII_KEYS/);
    }
  });
});
