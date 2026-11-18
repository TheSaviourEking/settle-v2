import { constants, createCipheriv, createHash, createPublicKey, publicEncrypt, randomBytes, type KeyObject } from "node:crypto";

/**
 * A secret sealed for the offline escrow key (ADR 0006). A fresh AES-256-GCM data key encrypts
 * the secret; RSA-OAEP-SHA256 under the escrow public key wraps the data key. `v` and `keyId`
 * are bound as GCM additional data. Binary fields are base64url.
 */
export type EscrowEnvelope = {
  v: 1;
  keyId: string;
  wrappedDek: string;
  iv: string;
  ciphertext: string;
  tag: string;
};

export const ENVELOPE_VERSION = 1;
export const MIN_RSA_BITS = 4096;
export const DEK_BYTES = 32;
export const IV_BYTES = 12;
export const TAG_BYTES = 16;

/** GCM additional data: a changed version or key id fails authentication. */
export const envelopeAad = (v: number, keyId: string): Buffer => Buffer.from(`settle-escrow:v${v}:${keyId}`, "utf8");

/** `sha256:` + hex of the SPKI DER: the escrow key's identity (ESCROW_KEY_ID). */
export function escrowKeyId(publicKeyPem: string): string {
  return fingerprint(createPublicKey(publicKeyPem));
}

const fingerprint = (key: KeyObject): string =>
  `sha256:${createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex")}`;

function escrowPublicKey(publicKeyPem: string, keyId: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPublicKey(publicKeyPem);
  } catch {
    throw new Error("escrow: the public key PEM does not parse");
  }
  if (key.asymmetricKeyType !== "rsa") throw new Error("escrow: the public key must be RSA");
  if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS) {
    throw new Error(`escrow: the public key must be at least ${MIN_RSA_BITS} bits`);
  }
  if (fingerprint(key) !== keyId) throw new Error("escrow: the key id is not the public key's fingerprint");
  return key;
}

/** Seals `secret` for the escrow key. The caller owns (and should zero) `secret`. Never throws key material. */
export function seal(publicKeyPem: string, keyId: string, secret: Uint8Array): EscrowEnvelope {
  const key = escrowPublicKey(publicKeyPem, keyId);
  const dek = randomBytes(DEK_BYTES);
  try {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", dek, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(envelopeAad(ENVELOPE_VERSION, keyId));
    const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
    const wrappedDek = publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, dek);
    return {
      v: ENVELOPE_VERSION,
      keyId,
      wrappedDek: wrappedDek.toString("base64url"),
      iv: iv.toString("base64url"),
      ciphertext: ciphertext.toString("base64url"),
      tag: cipher.getAuthTag().toString("base64url"),
    };
  } finally {
    dek.fill(0);
  }
}
