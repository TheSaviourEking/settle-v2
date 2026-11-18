import { constants, createPrivateKey, createPublicKey, privateDecrypt, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { escrowKeyId, type EscrowEnvelope } from "@settle/adapter-escrow";
import { open } from "@settle/adapter-escrow/breakglass";
import { deriveEvmAddress } from "@settle/adapter-evm";
import postgres from "postgres";
import { errorCode, fromInvocation, onlineInterfaces, parseArgs, type Console } from "./io.js";

/** Recovers an envelope's data key. One implementation today (the offline PEM); a KMS one can follow. */
export type Unwrap = ((wrappedDek: Uint8Array) => Promise<Uint8Array>) & {
  /** `sha256:` + hex of the SPKI DER of the key this unwraps for: a different key is not a MISMATCH. */
  readonly keyId: string;
};

export type VerifyIo = Console & {
  /** Prompts on the terminal with echo off. Injected in tests. */
  readPassphrase(prompt: string): Promise<string>;
  env: { DATABASE_ESCROW_URL?: string | undefined };
  /** Injected in tests; defaults to `os.networkInterfaces`. */
  networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
};

export const EXIT = { match: 0, mismatch: 1, notFound: 2, keyUnusable: 3, error: 4 } as const;
const USAGE = "usage: node tools/escrow/dist/verify-cli.js --account <providerAccountId> --key <escrow-private.pem> [--i-am-offline]";
const EVM = /^0x[0-9a-f]{40}$/;

/** The escrow key file could not be read, decrypted or used. Carries no key material or passphrase. */
export class EscrowKeyError extends Error {
  constructor(detail: string) {
    super(`could not open the escrow key: ${detail}`);
    this.name = "EscrowKeyError";
  }
}

/** RSA-OAEP-SHA256 unwrap with the passphrase-encrypted offline PEM (ADR 0006). */
export function fileKeyUnwrap(pemPath: string, passphrase: string): Unwrap {
  let pem: string;
  try {
    pem = readFileSync(pemPath, "utf8");
  } catch (e) {
    throw new EscrowKeyError(`cannot read the key file (${errorCode(e)})`);
  }
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem, format: "pem", passphrase });
  } catch {
    // OpenSSL's message says nothing useful and is not ours to relay.
    throw new EscrowKeyError("wrong passphrase, or not an encrypted private key");
  }
  if (key.asymmetricKeyType !== "rsa") throw new EscrowKeyError("not an RSA key");
  const keyId = escrowKeyId(createPublicKey(key).export({ type: "spki", format: "pem" }).toString());
  // The Buffer itself (a Uint8Array), not a copy, so the caller can zero it.
  const unwrap = async (wrappedDek: Uint8Array): Promise<Uint8Array> =>
    privateDecrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, wrappedDek);
  return Object.assign(unwrap, { keyId });
}

type Row = { key_id: string; envelope: EscrowEnvelope | string; evm_address: string };
type Found = { kind: "found"; address: string; row: Row } | { kind: "not_found" } | { kind: "error"; message: string };

/**
 * The exact ref provisionWallet wrote, `wallet:{providerAccountId}:{evmAddress}`, from the account's one
 * base address. Never prefix-matches refs or picks among several candidates.
 */
async function lookup(url: string, account: string): Promise<Found> {
  let sql: postgres.Sql | undefined;
  try {
    sql = postgres(url, { max: 1, onnotice: () => {}, connect_timeout: 10 });
    const addrs = await sql<{ address: string }[]>`
      select address from wallet_addresses where chain = 'base' and provider_account_id = ${account}`;
    if (addrs.length === 0) return { kind: "not_found" };
    if (addrs.length > 1) return { kind: "error", message: `account has ${addrs.length} base addresses; refusing to choose one` };
    const address = (addrs[0]?.address ?? "").toLowerCase();
    if (!EVM.test(address)) return { kind: "error", message: "the recorded base address is not an EVM address" };
    const rows = await sql<Row[]>`
      select key_id, envelope, evm_address from escrow.keys where ref = ${`wallet:${account}:${address}`}`;
    const row = rows[0];
    return row ? { kind: "found", address, row } : { kind: "not_found" };
  } catch (e) {
    return { kind: "error", message: `could not read escrow (${errorCode(e)})` };
  } finally {
    await sql?.end({ timeout: 5 });
  }
}

/**
 * `pnpm escrow:verify` (ADR 0006): opens one account's escrowed key with the offline private key, derives its
 * EVM address and compares it with `escrow.keys.evm_address` and `wallet_addresses`. Prints exactly `match`
 * (exit 0) or `MISMATCH` (exit 1); `not found` is exit 2, an unusable escrow key exit 3, anything else exit 4.
 * Never prints, writes or returns key material.
 */
export async function runVerify(argv: string[], io: VerifyIo, unwrapFor: (pemPath: string, passphrase: string) => Unwrap = fileKeyUnwrap): Promise<number> {
  const args = parseArgs(argv, { values: ["account", "key"], flags: ["i-am-offline"] });
  if ("error" in args || !args.values.account || !args.values.key) {
    io.err("error" in args ? `${args.error}\n${USAGE}` : USAGE);
    return EXIT.error;
  }
  // The private key is only ever loaded on the offline machine, against a local copy of the export.
  if (!args.flags.has("i-am-offline")) {
    const up = onlineInterfaces((io.networkInterfaces ?? networkInterfaces)());
    if (up.length > 0) {
      io.err(`refusing to run: non-loopback network interfaces are up (${up.join(", ")}). Verify on the offline machine (docs/runbooks/escrow-exit.md).`);
      io.err("If this machine is offline (an interface with only link-local addresses, say), pass --i-am-offline.");
      return EXIT.error;
    }
  }
  const { account } = args.values;
  const keyPath = fromInvocation(args.values.key);
  const url = io.env.DATABASE_ESCROW_URL;
  if (!url) {
    io.err("DATABASE_ESCROW_URL is required: a drill login in role settle_escrow_reader (see docs/runbooks/escrow-exit.md)");
    return EXIT.error;
  }

  // Read first, then prompt: the connection is closed before the passphrase is typed.
  const found = await lookup(url, account);
  if (found.kind === "not_found") {
    io.err(`not found: no escrowed key for account ${JSON.stringify(account)}`);
    return EXIT.notFound;
  }
  if (found.kind === "error") {
    io.err(found.message);
    return EXIT.error;
  }
  const { row, address } = found;

  let passphrase: string;
  try {
    passphrase = await io.readPassphrase("Escrow key passphrase: ");
  } catch (e) {
    io.err(`could not read the passphrase: ${e instanceof Error ? e.message : "unknown error"}`);
    return EXIT.error;
  }

  let unwrap: Unwrap;
  try {
    unwrap = unwrapFor(keyPath, passphrase);
  } catch (e) {
    io.err(e instanceof EscrowKeyError ? e.message : "could not open the escrow key");
    return EXIT.keyUnusable;
  }
  // A hand-loaded copy may hold the envelope as a JSON string rather than an object.
  let envelope: EscrowEnvelope | undefined;
  try {
    envelope = (typeof row.envelope === "string" ? JSON.parse(row.envelope) : row.envelope) as EscrowEnvelope;
  } catch {
    envelope = undefined; // corrupt: MISMATCH below
  }
  // Envelope, row and key must all name the same escrow key before anything is unwrapped.
  if (envelope !== undefined && (envelope.keyId !== row.key_id || unwrap.keyId !== row.key_id)) {
    io.err("could not open the escrow key: this envelope was sealed for a different escrow key");
    return EXIT.keyUnusable;
  }

  // open() copies the data key it is given; the unwrap's own output is zeroed here.
  const deks: Uint8Array[] = [];
  const tracked = async (wrappedDek: Uint8Array) => {
    const dek = await unwrap(wrappedDek);
    deks.push(dek);
    return dek;
  };
  let derived: string | undefined;
  try {
    if (envelope === undefined) throw new Error("corrupt envelope");
    const secret = await open(envelope, tracked);
    try {
      // A view over `secret`, not a copy, so zeroing it below leaves no stray key bytes.
      derived = deriveEvmAddress(Buffer.from(secret.buffer, secret.byteOffset, secret.byteLength).toString("hex"));
    } finally {
      secret.fill(0);
    }
  } catch {
    // A tampered or corrupt envelope: authentication or unwrapping failed. Nothing about why is printed.
    derived = undefined;
  } finally {
    for (const dek of deks) dek.fill(0);
  }

  if (derived !== undefined && derived === row.evm_address && derived === address) {
    io.out("match");
    return EXIT.match;
  }
  io.out("MISMATCH");
  return EXIT.mismatch;
}
