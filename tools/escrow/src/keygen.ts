import { generateKeyPair, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { escrowKeyId } from "@settle/adapter-escrow";
import { errorCode, fromInvocation, gitWorkingTree, onlineInterfaces, parseArgs, type Console } from "./io.js";
import { encryptPrivateKeyPem } from "./pkcs8.js";

export const MIN_PASSPHRASE_CHARS = 16;
export const FILES = {
  privateKey: "escrow-private.pem",
  publicKey: "escrow-public.pem.b64",
  keyId: "escrow-key-id.txt",
} as const;

export type KeygenIo = Console & {
  /** Prompts on the terminal with echo off. Injected in tests. */
  readPassphrase(prompt: string): Promise<string>;
  /** Injected in tests; defaults to `os.networkInterfaces`. */
  networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
};

const USAGE = "usage: node tools/escrow/dist/keygen-cli.js --out <dir> [--i-am-offline]";
const REFUSED = 2;

/**
 * Writes every file under a temporary name in `out`, then links each to its final name. `link` never
 * replaces an existing file (EEXIST), unlike `rename`. On any failure the files this call created are
 * removed (never one that was already there), and so is `out` if this call created it.
 */
async function writeAllOrNothing(out: string, files: [name: string, data: string][]): Promise<void> {
  const created = await mkdir(out, { recursive: true, mode: 0o700 });
  const tag = randomBytes(6).toString("hex");
  const temps: string[] = [];
  const linked: string[] = [];
  try {
    for (const [name, data] of files) {
      const tmp = join(out, `.${name}.${tag}.tmp`);
      // Tracked before the write: a write that creates the file and then fails must still be cleaned up.
      temps.push(tmp);
      await writeFile(tmp, data, { flag: "wx", mode: 0o600 });
    }
    for (const [i, [name]] of files.entries()) {
      await link(temps[i] ?? "", join(out, name));
      linked.push(join(out, name));
    }
  } catch (e) {
    await Promise.allSettled(linked.map((f) => unlink(f)));
    throw e;
  } finally {
    await Promise.allSettled(temps.map((f) => unlink(f)));
    if (created !== undefined && linked.length < files.length) await rmdir(out).catch(() => undefined);
  }
}

/**
 * `pnpm escrow:keygen` (ADR 0006): generates the offline escrow key pair on the offline machine.
 * Writes the passphrase-encrypted private key, the public key as base64 (ESCROW_PUBLIC_KEY_PEM) and its
 * fingerprint (ESCROW_KEY_ID). Prints only paths and the fingerprint, never key material or the passphrase.
 */
export async function runKeygen(argv: string[], io: KeygenIo): Promise<number> {
  const args = parseArgs(argv, { values: ["out"], flags: ["i-am-offline"] });
  if ("error" in args || args.values.out === undefined) {
    io.err("error" in args ? `${args.error}\n${USAGE}` : USAGE);
    return REFUSED;
  }
  const out = fromInvocation(args.values.out);

  if (!args.flags.has("i-am-offline")) {
    const up = onlineInterfaces((io.networkInterfaces ?? networkInterfaces)());
    if (up.length > 0) {
      io.err(`refusing to run: non-loopback network interfaces are up (${up.join(", ")}). Generate the escrow key on an offline machine.`);
      io.err("If this machine is offline (an interface with only link-local addresses, say), pass --i-am-offline.");
      return REFUSED;
    }
  }

  const repo = gitWorkingTree(out);
  if (repo !== undefined) {
    io.err(`refusing to write into a git working tree (${repo}): the private key must never be committed.`);
    return REFUSED;
  }

  for (const f of Object.values(FILES)) {
    if (existsSync(join(out, f))) {
      io.err(`refusing to overwrite: ${join(out, f)} already exists.`);
      return REFUSED;
    }
  }

  let passphrase: string;
  try {
    passphrase = await io.readPassphrase("Escrow key passphrase: ");
    const again = await io.readPassphrase("Repeat the passphrase: ");
    if (passphrase !== again) {
      io.err("the passphrases do not match; nothing was written.");
      return REFUSED;
    }
  } catch (e) {
    io.err(`could not read the passphrase: ${e instanceof Error ? e.message : "unknown error"}`);
    return REFUSED;
  }
  if ([...passphrase].length < MIN_PASSPHRASE_CHARS) {
    io.err(`the passphrase must be at least ${MIN_PASSPHRASE_CHARS} characters; nothing was written.`);
    return REFUSED;
  }

  io.err("generating an RSA-4096 key pair (this takes a few seconds)...");
  let keyId: string;
  try {
    const { publicKey, privateKey } = await promisify(generateKeyPair)("rsa", { modulusLength: 4096 });
    const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    keyId = escrowKeyId(publicPem);
    await writeAllOrNothing(out, [
      [FILES.privateKey, encryptPrivateKeyPem(privateKey, passphrase)],
      [FILES.publicKey, Buffer.from(publicPem, "utf8").toString("base64")],
      [FILES.keyId, keyId],
    ]);
  } catch (e) {
    const exists = errorCode(e) === "EEXIST";
    io.err(`${exists ? "a target file appeared while keygen ran" : `could not write the key (${errorCode(e)})`}; nothing was written.`);
    return REFUSED;
  }

  io.out(`wrote ${join(out, FILES.privateKey)} (encrypted; keep offline)`);
  io.out(`wrote ${join(out, FILES.publicKey)} (ESCROW_PUBLIC_KEY_PEM)`);
  io.out(`wrote ${join(out, FILES.keyId)} (ESCROW_KEY_ID)`);
  io.out(`ESCROW_KEY_ID=${keyId}`);
  return 0;
}
