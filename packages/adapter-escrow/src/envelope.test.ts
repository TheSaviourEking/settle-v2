import { generateKeyPairSync, randomBytes } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { open } from "./breakglass.js";
import { seal, type EscrowEnvelope } from "./envelope.js";
import * as main from "./index.js";
import { generateEscrowKey, rsaUnwrap, type EscrowTestKey } from "./test/keys.js";

let k: EscrowTestKey;
beforeAll(() => {
  k = generateEscrowKey();
});

const B64URL = /^[A-Za-z0-9_-]+$/;
const flip = (b64: string): string => {
  const b = Buffer.from(b64, "base64url");
  b[0] = (b[0] ?? 0) ^ 0x01;
  return b.toString("base64url");
};

describe("escrow envelope", () => {
  it("open(seal(pub, id, s), privateDecrypt) returns s", async () => {
    const s = randomBytes(32);
    const env = seal(k.publicKeyPem, k.keyId, s);
    expect(env.v).toBe(1);
    expect(env.keyId).toBe(k.keyId);
    for (const f of [env.wrappedDek, env.iv, env.ciphertext, env.tag]) expect(f).toMatch(B64URL);
    expect(Buffer.from(env.wrappedDek, "base64url")).toHaveLength(512); // RSA-4096
    expect(Buffer.from(env.iv, "base64url")).toHaveLength(12);
    expect(Buffer.from(env.tag, "base64url")).toHaveLength(16);
    expect(Buffer.from(await open(env, rsaUnwrap(k.privateKey))).equals(s)).toBe(true);
  });

  it("each seal uses a fresh data key and IV", () => {
    const s = randomBytes(32);
    const a = seal(k.publicKeyPem, k.keyId, s);
    const b = seal(k.publicKeyPem, k.keyId, s);
    expect(a.wrappedDek).not.toBe(b.wrappedDek);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  it("a tampered ciphertext, IV, tag, wrapped key or key id throws", async () => {
    const env = seal(k.publicKeyPem, k.keyId, randomBytes(32));
    const unwrap = rsaUnwrap(k.privateKey);
    for (const f of ["ciphertext", "iv", "tag", "wrappedDek"] as const) {
      await expect(open({ ...env, [f]: flip(env[f]) }, unwrap)).rejects.toThrow();
    }
    await expect(open({ ...env, keyId: `sha256:${"0".repeat(64)}` }, unwrap)).rejects.toThrow();
  });

  it("open refuses v !== 1 before unwrapping", async () => {
    const env = seal(k.publicKeyPem, k.keyId, randomBytes(32));
    let unwrapped = false;
    const unwrap = async (w: Uint8Array) => ((unwrapped = true), rsaUnwrap(k.privateKey)(w));
    await expect(open({ ...env, v: 2 } as unknown as EscrowEnvelope, unwrap)).rejects.toThrow(/version/i);
    expect(unwrapped).toBe(false);
  });

  it("open rejects an unwrap that does not return a 32-byte data key", async () => {
    const env = seal(k.publicKeyPem, k.keyId, randomBytes(32));
    await expect(open(env, async () => new Uint8Array(16))).rejects.toThrow(/data key/i);
  });

  it("seal errors never contain the secret", () => {
    const s = randomBytes(32);
    const hex = s.toString("hex");
    for (const pem of ["not a pem", k.publicKeyPem.replace("PUBLIC", "PRIVATE")]) {
      let msg = "";
      try {
        seal(pem, k.keyId, s);
      } catch (e) {
        msg = `${e instanceof Error ? `${e.message} ${e.stack}` : String(e)}`;
      }
      expect(msg).not.toBe("");
      expect(msg).not.toContain(hex);
    }
  });

  it("seal refuses a sub-4096-bit or non-RSA key, and a key id that is not its fingerprint", () => {
    const s = randomBytes(32);
    const weak = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }).toString();
    expect(() => seal(weak, k.keyId, s)).toThrow(/4096/);
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString();
    expect(() => seal(ec, k.keyId, s)).toThrow(/RSA/);
    expect(() => seal(k.publicKeyPem, `sha256:${"0".repeat(64)}`, s)).toThrow(/fingerprint/);
  });

  it("the main entry never exports open", () => {
    expect(Object.keys(main)).not.toContain("open");
    expect(Object.keys(main).sort()).toEqual(["createEscrowVault", "escrowKeyId", "seal"]);
  });
});
