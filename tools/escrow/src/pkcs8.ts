import { createCipheriv, pbkdf2Sync, randomBytes, type KeyObject } from "node:crypto";

/**
 * PBKDF2-HMAC-SHA256 iterations for the escrow private key's PEM. Node's own encrypted export uses
 * OpenSSL's default (2048), far too few for a key that guards every wallet, so the PKCS#8
 * EncryptedPrivateKeyInfo is built here. OpenSSL (and so `createPrivateKey`) reads it back.
 */
export const PBKDF2_ITERATIONS = 1_000_000;
const SALT_BYTES = 16;
const IV_BYTES = 16;

const OID = {
  pbes2: "1.2.840.113549.1.5.13",
  pbkdf2: "1.2.840.113549.1.5.12",
  hmacWithSHA256: "1.2.840.113549.2.9",
  aes256Cbc: "2.16.840.1.101.3.4.1.42",
};

function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, content: Buffer): Buffer => Buffer.concat([Buffer.from([tag]), len(content.length), content]);
const seq = (...items: Buffer[]): Buffer => tlv(0x30, Buffer.concat(items));
const octets = (b: Buffer): Buffer => tlv(0x04, b);
const nul = (): Buffer => Buffer.from([0x05, 0x00]);

function int(n: number): Buffer {
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  if (bytes.length === 0 || (bytes[0] ?? 0) & 0x80) bytes.unshift(0);
  return tlv(0x02, Buffer.from(bytes));
}

function oid(dotted: string): Buffer {
  const [a = 0, b = 0, ...rest] = dotted.split(".").map(Number);
  const out = [40 * a + b];
  for (const arc of rest) {
    const chunk: number[] = [arc & 0x7f];
    for (let v = Math.floor(arc / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift(0x80 | (v & 0x7f));
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}

/**
 * The private key as an `ENCRYPTED PRIVATE KEY` PEM: PKCS#8 under PBES2, PBKDF2-HMAC-SHA256
 * ({@link PBKDF2_ITERATIONS} iterations, 16-byte salt), AES-256-CBC. Intermediate buffers holding
 * the plaintext key or the derived key are zeroed.
 */
export function encryptPrivateKeyPem(privateKey: KeyObject, passphrase: string): string {
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const plain = privateKey.export({ type: "pkcs8", format: "der" });
  const pass = Buffer.from(passphrase, "utf8");
  let kek: Buffer;
  try {
    kek = pbkdf2Sync(pass, salt, PBKDF2_ITERATIONS, 32, "sha256");
  } finally {
    pass.fill(0);
  }
  let encrypted: Buffer;
  try {
    const cipher = createCipheriv("aes-256-cbc", kek, iv);
    encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  } finally {
    plain.fill(0);
    kek.fill(0);
  }
  const algorithm = seq(
    oid(OID.pbes2),
    seq(
      seq(oid(OID.pbkdf2), seq(octets(salt), int(PBKDF2_ITERATIONS), seq(oid(OID.hmacWithSHA256), nul()))),
      seq(oid(OID.aes256Cbc), octets(iv)),
    ),
  );
  const der = seq(algorithm, octets(encrypted));
  const body = der.toString("base64").replace(/.{1,64}/g, "$&\n");
  return `-----BEGIN ENCRYPTED PRIVATE KEY-----\n${body}-----END ENCRYPTED PRIVATE KEY-----\n`;
}
