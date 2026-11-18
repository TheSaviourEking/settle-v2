import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, type NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { createEscrowVault, escrowKeyId } from "@settle/adapter-escrow";
import { secretHandoff } from "@settle/ports";
import { ADMIN_URL, testDbNames, urlFor, useTestDb } from "@settle/persistence/testing";
import postgres from "postgres";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encryptPrivateKeyPem } from "./pkcs8.js";
import { fileKeyUnwrap, runVerify, type VerifyIo } from "./verify.js";

const t = useTestDb();
const PASS = "drill passphrase, held by two people";
const DRILL_LOGIN = `escrow_drill_${process.pid}_${(process.env.VITEST_POOL_ID ?? "0").replace(/\W/g, "")}`;
const DRILL_PASSWORD = "drill-only";

let scratch: string;
let keyPath: string;
let otherKeyPath: string;
let publicKeyPem: string;
let keyId: string;
let drillUrl: string;

function rsaPair() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 4096 });
  return { publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(), privateKey };
}

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "settle-escrow-verify-"));
  const main = rsaPair();
  publicKeyPem = main.publicPem;
  keyId = escrowKeyId(publicKeyPem);
  keyPath = join(scratch, "escrow-private.pem");
  await writeFile(keyPath, encryptPrivateKeyPem(main.privateKey, PASS), { mode: 0o600 });
  const other = rsaPair();
  otherKeyPath = join(scratch, "other-private.pem");
  await writeFile(otherKeyPath, encryptPrivateKeyPem(other.privateKey, PASS), { mode: 0o600 });

  // Roles are cluster-wide and named by pid: a run that was killed leaves its login behind. Drop the ones
  // whose process is gone (never a live run's), so the reader role is back to "granted to nobody".
  const stale = await t.owner<{ rolname: string }[]>`select rolname from pg_roles where rolname like 'escrow\_drill\_%'`;
  for (const { rolname } of stale) {
    const pid = Number(/^escrow_drill_(\d+)_/.exec(rolname)?.[1]);
    if (!Number.isInteger(pid) || pid === process.pid) continue;
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    if (!alive) await t.owner.unsafe(`drop role if exists "${rolname}"`);
  }

  // The drill login: a member of settle_escrow_reader, nothing else.
  await t.owner.unsafe(`drop role if exists ${DRILL_LOGIN}`);
  await t.owner.unsafe(`create role ${DRILL_LOGIN} login password '${DRILL_PASSWORD}' in role settle_escrow_reader`);
  drillUrl = urlFor(testDbNames().worker, { name: DRILL_LOGIN, password: DRILL_PASSWORD });
});
afterAll(async () => {
  await t.owner.unsafe(`drop role if exists ${DRILL_LOGIN}`);
  await rm(scratch, { recursive: true, force: true });
});

/** Provisions one wallet the way provisionWallet does: wallet_addresses row and a sealed envelope. */
async function provision(opts: { escrowAddress?: string } = {}) {
  const pk = generatePrivateKey();
  const address = privateKeyToAccount(pk).address.toLowerCase();
  const userId = randomUUID();
  const account = `acct-${randomUUID()}`;
  await t.owner`insert into users (id, username, display_name) values (${userId}, ${`u${userId.slice(0, 8)}`}, 'Drill')`;
  await t.owner`insert into wallet_addresses (chain, address, user_id, provider_account_id) values ('base', ${address}, ${userId}, ${account})`;
  const vault = createEscrowVault({ db: t.db, publicKeyPem, keyId, clock: { now: () => new Date() } });
  const escrowed = opts.escrowAddress ?? address;
  if (escrowed === address) {
    const r = await vault.escrow(`wallet:${account}:${address}`, secretHandoff(pk.slice(2)), { evmAddress: address });
    expect(r.kind).toBe("ok");
  }
  return { pk, address, account, userId, ref: `wallet:${account}:${address}` };
}

const loopbackOnly = (): NodeJS.Dict<NetworkInterfaceInfo[]> => ({
  lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
});

function io(over: Partial<VerifyIo> = {}) {
  const lines = { out: [] as string[], err: [] as string[] };
  const value: VerifyIo = {
    readPassphrase: async () => PASS,
    out: (l) => void lines.out.push(l),
    err: (l) => void lines.err.push(l),
    env: { DATABASE_ESCROW_URL: drillUrl },
    networkInterfaces: loopbackOnly,
    ...over,
  };
  return { io: value, lines, all: () => [...lines.out, ...lines.err].join("\n") };
}

describe("escrow:verify", () => {
  it("verify reports match without printing the key", async () => {
    const w = await provision();
    const v = io();
    expect(await runVerify(["--account", w.account, "--key", keyPath], v.io)).toBe(0);
    expect(v.lines.out).toEqual(["match"]);
    const all = v.all();
    expect(all).not.toMatch(/[0-9a-fA-F]{64}/);
    expect(all).not.toContain(w.pk.slice(2));
    expect(all).not.toContain(PASS);
  });

  it("a tampered envelope gives MISMATCH and exit code 1", async () => {
    const w = await provision();
    // Flip one ciphertext character: GCM authentication fails.
    const [row] = await t.owner<{ c: string }[]>`select envelope ->> 'ciphertext' as c from escrow.keys where ref = ${w.ref}`;
    const c = row?.c ?? "";
    const flipped = (c[0] === "A" ? "B" : "A") + c.slice(1);
    await t.owner`update escrow.keys set envelope = jsonb_set(envelope, '{ciphertext}', to_jsonb(${flipped}::text)) where ref = ${w.ref}`;
    const v = io();
    expect(await runVerify(["--account", w.account, "--key", keyPath], v.io)).toBe(1);
    expect(v.lines.out).toEqual(["MISMATCH"]);
    expect(v.all()).not.toMatch(/[0-9a-fA-F]{64}/);
  });

  it("a recorded address that differs from the derived one gives MISMATCH", async () => {
    const w = await provision();
    await t.owner`update escrow.keys set evm_address = ${`0x${"1".repeat(40)}`} where ref = ${w.ref}`;
    const v = io();
    expect(await runVerify(["--account", w.account, "--key", keyPath], v.io)).toBe(1);
    expect(v.lines.out).toEqual(["MISMATCH"]);
  });

  it("a wrong passphrase gives exit code 3", async () => {
    const w = await provision();
    const v = io({ readPassphrase: async () => "not the passphrase at all" });
    expect(await runVerify(["--account", w.account, "--key", keyPath], v.io)).toBe(3);
    expect(v.lines.err.join("\n")).toContain("could not open the escrow key");
    expect(v.lines.out).toEqual([]);
    expect(v.all()).not.toContain("not the passphrase at all");
  });

  it("a different escrow key gives exit code 3, not MISMATCH", async () => {
    const w = await provision();
    const v = io();
    expect(await runVerify(["--account", w.account, "--key", otherKeyPath], v.io)).toBe(3);
    expect(v.lines.err.join("\n")).toContain("could not open the escrow key");
    expect(v.lines.out).toEqual([]);
  });

  it("a missing ref gives exit code 2 with not found", async () => {
    // An account with a base address but no envelope.
    const unescrowed = await provision({ escrowAddress: "none" });
    const a = io();
    expect(await runVerify(["--account", unescrowed.account, "--key", keyPath], a.io)).toBe(2);
    expect(a.lines.err.join("\n")).toContain("not found");
    expect(a.lines.out).toEqual([]);

    // An account with no base address at all.
    const b = io();
    expect(await runVerify(["--account", "acct-nobody", "--key", keyPath], b.io)).toBe(2);
    expect(b.lines.err.join("\n")).toContain("not found");
  });

  it("never prefix-matches: an account id that is a prefix of another's is not found", async () => {
    const w = await provision();
    const v = io();
    expect(await runVerify(["--account", w.account.slice(0, -4), "--key", keyPath], v.io)).toBe(2);
    expect(v.lines.err.join("\n")).toContain("not found");
  });

  it("refuses without DATABASE_ESCROW_URL and never echoes the URL", async () => {
    const w = await provision();
    const a = io({ env: {} });
    expect(await runVerify(["--account", w.account, "--key", keyPath], a.io)).toBe(4);
    expect(a.lines.err.join("\n")).toContain("DATABASE_ESCROW_URL");

    const b = io({ env: { DATABASE_ESCROW_URL: drillUrl.replace(DRILL_PASSWORD, "wrong-password-xyz") } });
    expect(await runVerify(["--account", w.account, "--key", keyPath], b.io)).toBe(4);
    expect(b.all()).not.toContain("wrong-password-xyz");
  });

  it("requires --account and --key", async () => {
    const a = io();
    expect(await runVerify(["--key", keyPath], a.io)).toBe(4);
    expect(a.lines.err.join("\n")).toContain("usage");
  });

  it("refuses to load the private key with a network interface up, unless --i-am-offline", async () => {
    const w = await provision();
    let prompted = false;
    const online = () => ({
      ...loopbackOnly(),
      en0: [{ address: "10.0.0.5", netmask: "255.0.0.0", family: "IPv4", mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "10.0.0.5/8" }] as NetworkInterfaceInfo[],
    });
    const a = io({ networkInterfaces: online, readPassphrase: async () => ((prompted = true), PASS) });
    expect(await runVerify(["--account", w.account, "--key", keyPath], a.io)).toBe(4);
    expect(a.lines.err.join("\n")).toMatch(/network interface.*en0/);
    expect(prompted).toBe(false);

    const b = io({ networkInterfaces: online });
    expect(await runVerify(["--account", w.account, "--key", keyPath, "--i-am-offline"], b.io)).toBe(0);
    expect(b.lines.out).toEqual(["match"]);
  });

  it("verifies against the offline machine's local copy (drill-schema.sql), as the runbook does", async () => {
    const w = await provision();
    await withLocalCopy(w, async (url) => {
      const v = io({ env: { DATABASE_ESCROW_URL: url } });
      expect(await runVerify(["--account", w.account, "--key", keyPath], v.io)).toBe(0);
      expect(v.lines.out).toEqual(["match"]);
    });
  });

  it("an envelope whose keyId differs from the row's key_id gives exit 3 before unwrapping", async () => {
    const w = await provision();
    // The real table's CHECK forbids this; a hand-loaded local copy does not.
    await withLocalCopy(
      w,
      async (url) => {
        let unwrapped = false;
        const v = io({ env: { DATABASE_ESCROW_URL: url } });
        const code = await runVerify(["--account", w.account, "--key", keyPath], v.io, (path, pass) => {
          const real = fileKeyUnwrap(path, pass);
          return Object.assign(async (d: Uint8Array) => ((unwrapped = true), real(d)), { keyId: real.keyId });
        });
        expect(code).toBe(3);
        expect(v.lines.err.join("\n")).toContain("could not open the escrow key");
        expect(v.lines.out).toEqual([]);
        expect(unwrapped).toBe(false);
      },
      (local) => local`update escrow.keys set envelope = jsonb_set(envelope, '{keyId}', to_jsonb(${`sha256:${"0".repeat(64)}`}::text))`,
    );
  });

  it("zeroes every data key the unwrap returned", async () => {
    const w = await provision();
    const outputs: Uint8Array[] = [];
    const v = io();
    const code = await runVerify(["--account", w.account, "--key", keyPath], v.io, (path, pass) => {
      const real = fileKeyUnwrap(path, pass);
      return Object.assign(
        async (d: Uint8Array) => {
          const dek = await real(d);
          outputs.push(dek);
          return dek;
        },
        { keyId: real.keyId },
      );
    });
    expect(code).toBe(0);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.length).toBe(32);
    expect(outputs[0]?.every((b) => b === 0)).toBe(true);
  });
});

/** Loads the account's exported rows into a fresh database built from drill-schema.sql, as on the offline machine. */
async function withLocalCopy(
  w: { ref: string; account: string },
  fn: (url: string) => Promise<void>,
  mutate?: (local: postgres.Sql) => PromiseLike<unknown>,
) {
  const drillDb = `${testDbNames().worker}_offline`.slice(0, 63);
  const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {} });
  await admin.unsafe(`drop database if exists ${drillDb} with (force)`);
  await admin.unsafe(`create database ${drillDb}`);
  const local = postgres(urlFor(drillDb), { max: 1, onnotice: () => {} });
  try {
    await local.unsafe(await readFile(join(import.meta.dirname, "..", "drill-schema.sql"), "utf8"));
    // What the export carries: the reader-visible columns only.
    const keys = await t.owner<{ ref: string; key_id: string; envelope: unknown; evm_address: string; created_at: Date }[]>`
      select ref, key_id, envelope, evm_address, created_at from escrow.keys where ref = ${w.ref}`;
    const addrs = await t.owner<{ chain: string; address: string; provider_account_id: string }[]>`
      select chain, address, provider_account_id from wallet_addresses where provider_account_id = ${w.account}`;
    for (const k of keys) {
      await local`insert into escrow.keys values (${k.ref}, ${k.key_id}, ${JSON.stringify(k.envelope)}::text::jsonb, ${k.evm_address}, ${k.created_at})`;
    }
    for (const a of addrs) await local`insert into wallet_addresses values (${a.chain}, ${a.address}, ${a.provider_account_id})`;
    if (mutate) await mutate(local);
    await fn(urlFor(drillDb));
  } finally {
    await local.end();
    await admin.unsafe(`drop database if exists ${drillDb} with (force)`);
    await admin.end();
  }
}
