import { createDecipheriv } from "node:crypto";
import { DEK_BYTES, ENVELOPE_VERSION, IV_BYTES, TAG_BYTES, envelopeAad, type EscrowEnvelope } from "./envelope.js";

export type { EscrowEnvelope } from "./envelope.js";

const B64URL = /^[A-Za-z0-9_-]+$/;

function field(env: EscrowEnvelope, name: "wrappedDek" | "iv" | "ciphertext" | "tag"): Buffer {
  const v = env[name];
  if (typeof v !== "string" || !B64URL.test(v)) throw new Error(`escrow: envelope field ${name} is not base64url`);
  return Buffer.from(v, "base64url");
}

/**
 * Break-glass only (ADR 0006): recovers a sealed secret. `unwrap` performs RSA-OAEP-SHA256
 * decryption with the offline private key; no server holds it. Never exported from the main entry.
 */
export async function open(
  envelope: EscrowEnvelope,
  unwrap: (wrappedDek: Uint8Array) => Promise<Uint8Array>,
): Promise<Uint8Array> {
  if (envelope?.v !== ENVELOPE_VERSION) throw new Error(`escrow: unsupported envelope version ${String(envelope?.v)}`);
  if (typeof envelope.keyId !== "string" || envelope.keyId === "") throw new Error("escrow: envelope has no key id");
  const iv = field(envelope, "iv");
  const tag = field(envelope, "tag");
  const ciphertext = field(envelope, "ciphertext");
  if (iv.length !== IV_BYTES) throw new Error("escrow: envelope IV has the wrong length");
  if (tag.length !== TAG_BYTES) throw new Error("escrow: envelope tag has the wrong length");
  const dek = Buffer.from(await unwrap(field(envelope, "wrappedDek")));
  try {
    if (dek.length !== DEK_BYTES) throw new Error("escrow: unwrap did not return a 32-byte data key");
    const decipher = createDecipheriv("aes-256-gcm", dek, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(envelopeAad(envelope.v, envelope.keyId));
    decipher.setAuthTag(tag);
    return new Uint8Array(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
  } finally {
    dek.fill(0);
  }
}
