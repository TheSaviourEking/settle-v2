import { createPrivateKey, createPublicKey } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import type { NetworkInterfaceInfo } from "node:os";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { escrowKeyId } from "@settle/adapter-escrow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PBKDF2_ITERATIONS } from "./pkcs8.js";
import { runKeygen, type KeygenIo } from "./keygen.js";

const PASS = "correct horse battery staple, offline";
const loopbackOnly = (): NodeJS.Dict<NetworkInterfaceInfo[]> => ({
  lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
});
const online = (): NodeJS.Dict<NetworkInterfaceInfo[]> => ({
  ...loopbackOnly(),
  en0: [{ address: "192.168.1.20", netmask: "255.255.255.0", family: "IPv4", mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "192.168.1.20/24" }],
});

function io(over: Partial<KeygenIo> & { passphrases?: string[] } = {}) {
  const lines = { out: [] as string[], err: [] as string[] };
  const queue = [...(over.passphrases ?? [PASS, PASS])];
  const value: KeygenIo = {
    readPassphrase: async () => queue.shift() ?? "",
    out: (l) => void lines.out.push(l),
    err: (l) => void lines.err.push(l),
    networkInterfaces: loopbackOnly,
    ...over,
  };
  return { io: value, lines };
}

let scratch: string;
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "settle-escrow-keygen-"));
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe("escrow:keygen", () => {
  it("keygen writes an encrypted private key and a matching fingerprint", async () => {
    const out = join(scratch, "ceremony");
    const { io: k, lines } = io();
    expect(await runKeygen(["--out", out], k)).toBe(0);
    expect((await readdir(out)).sort()).toEqual(["escrow-key-id.txt", "escrow-private.pem", "escrow-public.pem.b64"]);

    const pem = await readFile(join(out, "escrow-private.pem"), "utf8");
    expect(pem).toMatch(/^-----BEGIN ENCRYPTED PRIVATE KEY-----\n/);
    // Without the passphrase, or with the wrong one, the key does not load.
    expect(() => createPrivateKey(pem)).toThrow();
    expect(() => createPrivateKey({ key: pem, format: "pem", passphrase: "wrong passphrase entirely" })).toThrow();
    const priv = createPrivateKey({ key: pem, format: "pem", passphrase: PASS });
    expect(priv.asymmetricKeyType).toBe("rsa");
    expect(priv.asymmetricKeyDetails?.modulusLength).toBe(4096);

    // PBES2: PBKDF2-HMAC-SHA256 with at least 600k iterations, AES-256-CBC.
    const der = Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ""), "base64");
    expect(der.includes(Buffer.from("06092a864886f70d01050d", "hex"))).toBe(true); // pbes2
    expect(der.includes(Buffer.from("06092a864886f70d01050c", "hex"))).toBe(true); // pbkdf2
    expect(der.includes(Buffer.from("06082a864886f70d0209", "hex"))).toBe(true); // hmacWithSHA256
    expect(der.includes(Buffer.from("060960864801650304012a", "hex"))).toBe(true); // aes256-CBC
    expect(PBKDF2_ITERATIONS).toBe(1_000_000); // the plan requires at least 600k
    expect(der.includes(Buffer.from("02030f4240", "hex"))).toBe(true); // INTEGER 1000000

    const publicPem = Buffer.from(await readFile(join(out, "escrow-public.pem.b64"), "utf8"), "base64").toString("utf8");
    const keyId = await readFile(join(out, "escrow-key-id.txt"), "utf8");
    expect(keyId).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(escrowKeyId(publicPem)).toBe(keyId);
    expect(escrowKeyId(createPublicKey(priv).export({ type: "spki", format: "pem" }).toString())).toBe(keyId);

    // Owner-only files; nothing secret on the console.
    for (const f of ["escrow-private.pem", "escrow-public.pem.b64", "escrow-key-id.txt"]) {
      expect((await stat(join(out, f))).mode & 0o077).toBe(0);
    }
    const console = [...lines.out, ...lines.err].join("\n");
    expect(console).not.toContain(PASS);
    expect(console).not.toContain("PRIVATE KEY");
    expect(console).toContain(keyId); // the fingerprint is public: the operator copies it
  });

  it("keygen refuses a target inside a git repo", async () => {
    const repo = join(scratch, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    const inRepo = join(repo, "nested", "keys");
    const a = io();
    expect(await runKeygen(["--out", inRepo], a.io)).toBe(2);
    expect(a.lines.err.join("\n")).toContain("git working tree");
    await expect(stat(inRepo)).rejects.toThrow();

    // This checkout, too (a worktree's .git is a file).
    const b = io();
    expect(await runKeygen(["--out", resolve(import.meta.dirname, "keys-out")], b.io)).toBe(2);
    expect(b.lines.err.join("\n")).toContain("git working tree");
  });

  it("keygen refuses a git repo reached through a symlink", async () => {
    const repo = join(scratch, "linked-repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(repo, "inside"), { recursive: true });
    const outsideDir = join(scratch, "links");
    await mkdir(outsideDir, { recursive: true });

    // --out is itself a symlink into the repo.
    await symlink(join(repo, "inside"), join(outsideDir, "to-inside"));
    const a = io();
    expect(await runKeygen(["--out", join(outsideDir, "to-inside")], a.io)).toBe(2);
    expect(a.lines.err.join("\n")).toContain("git working tree");

    // --out passes through a symlinked directory and names a directory that does not exist yet.
    await symlink(repo, join(outsideDir, "to-repo"));
    const b = io();
    expect(await runKeygen(["--out", join(outsideDir, "to-repo", "new", "keys")], b.io)).toBe(2);
    expect(b.lines.err.join("\n")).toContain("git working tree");
    await expect(stat(join(repo, "new"))).rejects.toThrow();
    expect(await readdir(join(repo, "inside"))).toEqual([]);
  });

  it("keygen writes atomically: a file that appears mid-run leaves no partial key and is not overwritten", async () => {
    const out = join(scratch, "race");
    await mkdir(out);
    let calls = 0;
    const a = io({
      readPassphrase: async () => {
        // While the operator types, another process creates one of the target files.
        if (++calls === 2) await writeFile(join(out, "escrow-key-id.txt"), "intruder");
        return PASS;
      },
    });
    expect(await runKeygen(["--out", out], a.io)).toBe(2);
    const err = a.lines.err.join("\n");
    expect(err).toContain("nothing was written");
    expect(err).not.toMatch(/\n\s+at /); // no stack trace
    expect(await readdir(out)).toEqual(["escrow-key-id.txt"]);
    expect(await readFile(join(out, "escrow-key-id.txt"), "utf8")).toBe("intruder");
  });

  it("keygen refuses to run with a network interface up, unless --i-am-offline", async () => {
    const out = join(scratch, "net");
    const a = io({ networkInterfaces: online });
    expect(await runKeygen(["--out", out], a.io)).toBe(2);
    expect(a.lines.err.join("\n")).toMatch(/network interface.*en0/);
    await expect(stat(out)).rejects.toThrow();

    // --i-am-offline skips the check: it reaches the passphrase step (here, a mismatch).
    const b = io({ networkInterfaces: online, passphrases: [PASS, `${PASS}!`] });
    expect(await runKeygen(["--out", out, "--i-am-offline"], b.io)).toBe(2);
    expect(b.lines.err.join("\n")).toContain("passphrases do not match");
    await expect(stat(out)).rejects.toThrow();
  });

  it("keygen refuses a short passphrase and never overwrites an existing key", async () => {
    const short = io({ passphrases: ["short", "short"] });
    expect(await runKeygen(["--out", join(scratch, "short")], short.io)).toBe(2);
    expect(short.lines.err.join("\n")).toMatch(/at least \d+ characters/);

    const out = join(scratch, "exists");
    await mkdir(out);
    await writeFile(join(out, "escrow-private.pem"), "keep me");
    const again = io();
    expect(await runKeygen(["--out", out], again.io)).toBe(2);
    expect(again.lines.err.join("\n")).toContain("already exists");
    expect(await readFile(join(out, "escrow-private.pem"), "utf8")).toBe("keep me");
  });

  it("keygen requires --out", async () => {
    const a = io();
    expect(await runKeygen([], a.io)).toBe(2);
    expect(a.lines.err.join("\n")).toContain("usage");
  });
});
