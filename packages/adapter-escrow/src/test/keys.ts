import { createHash, generateKeyPairSync, privateDecrypt, constants, type KeyObject } from "node:crypto";

export type EscrowTestKey = { publicKeyPem: string; keyId: string; privateKey: KeyObject };

/** A fresh RSA-4096 escrow pair. Slow (seconds): generate once per test file. */
export function generateEscrowKey(): EscrowTestKey {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 4096 });
  const der = publicKey.export({ type: "spki", format: "der" });
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    keyId: `sha256:${createHash("sha256").update(der).digest("hex")}`,
    privateKey,
  };
}

/** What the offline break-glass machine does with the private half. */
export const rsaUnwrap = (privateKey: KeyObject) => async (wrappedDek: Uint8Array) =>
  new Uint8Array(privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, wrappedDek));
