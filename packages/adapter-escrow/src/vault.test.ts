import { createDb } from "@settle/persistence";
import { APP_LOGIN, APP_PASSWORD, urlFor, useTestDb } from "@settle/persistence/testing";
import { FixedClock } from "@settle/fakes";
import { secretHandoff, type Logger } from "@settle/ports";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { open } from "./breakglass.js";
import type { EscrowEnvelope } from "./envelope.js";
import { generateEscrowKey, rsaUnwrap, type EscrowTestKey } from "./test/keys.js";
import { createEscrowVault } from "./vault.js";

const t = useTestDb();
const NOW = new Date("2026-11-17T10:00:00Z");
let k: EscrowTestKey;
beforeAll(() => {
  k = generateEscrowKey();
});
beforeEach(async () => {
  await t.owner`truncate escrow.keys`;
});

type Line = { level: string; event: string; fields?: Record<string, unknown>; err?: unknown };
function spyLogger(lines: Line[] = [], base: Record<string, unknown> = {}): Logger & { lines: Line[] } {
  const push = (level: string) => (event: string, fields?: Record<string, unknown>, err?: unknown) =>
    void lines.push({ level, event, fields: { ...base, ...fields }, err });
  return { lines, info: push("info"), warn: push("warn"), error: push("error"), child: (f) => spyLogger(lines, { ...base, ...f }) };
}

const wallet = () => {
  const pk = generatePrivateKey(); // 0x-prefixed
  return { pk, hex: pk.slice(2), address: privateKeyToAccount(pk).address }; // address is checksummed
};
const vault = (logger?: Logger) =>
  createEscrowVault({ db: t.db, publicKeyPem: k.publicKeyPem, keyId: k.keyId, clock: new FixedClock(NOW), ...(logger ? { logger } : {}) });
const rows = () =>
  t.owner<{ ref: string; key_id: string; envelope: EscrowEnvelope; evm_address: string; created_at: Date }[]>`
    select * from escrow.keys order by ref`;

describe("escrow vault", () => {
  it("seals the key under the escrow public key; only the private half opens it", async () => {
    const w = wallet();
    const r = await vault().escrow("wallet:a1", secretHandoff(w.hex), { evmAddress: w.address.toLowerCase() });
    expect(r).toEqual({ kind: "ok", value: undefined });
    const [row] = await rows();
    expect(row).toMatchObject({ ref: "wallet:a1", key_id: k.keyId, evm_address: w.address.toLowerCase(), created_at: NOW });
    expect(row?.envelope.v).toBe(1);
    expect(row?.envelope.keyId).toBe(k.keyId);
    expect(JSON.stringify(row)).not.toContain(w.hex);
    if (!row) throw new Error("expected a row");
    const opened = await open(row.envelope, rsaUnwrap(k.privateKey));
    expect(Buffer.from(opened).toString("hex")).toBe(w.hex);
  });

  it("accepts keys with or without 0x and a checksummed expected address", async () => {
    const a = wallet();
    const b = wallet();
    expect((await vault().escrow("wallet:a", secretHandoff(a.pk), { evmAddress: a.address })).kind).toBe("ok");
    expect((await vault().escrow("wallet:b", secretHandoff(b.hex), { evmAddress: b.address })).kind).toBe("ok");
    expect((await rows()).map((r) => r.evm_address)).toEqual([a.address.toLowerCase(), b.address.toLowerCase()]);
  });

  it("rejects a key that does not derive the wallet address", async () => {
    const w = wallet();
    const other = wallet();
    const r = await vault().escrow("wallet:a1", secretHandoff(w.hex), { evmAddress: other.address.toLowerCase() });
    expect(r).toMatchObject({ kind: "rejected", code: "ESCROW_KEY_MISMATCH" });
    const bad = await vault().escrow("wallet:a2", secretHandoff("not-a-key"), { evmAddress: other.address });
    expect(bad).toMatchObject({ kind: "rejected", code: "ESCROW_KEY_MISMATCH" });
    expect(await rows()).toHaveLength(0);
  });

  it("escrowing the same ref twice is ok and leaves one row", async () => {
    const w = wallet();
    const v = vault();
    const once = await v.escrow("wallet:a1", secretHandoff(w.hex), { evmAddress: w.address });
    const [first] = await rows();
    const twice = await v.escrow("wallet:a1", secretHandoff(w.hex), { evmAddress: w.address });
    expect([once.kind, twice.kind]).toEqual(["ok", "ok"]);
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]?.envelope).toEqual(first?.envelope); // the first envelope stands
  });

  it("ref is the only unique constraint, so a targetless ON CONFLICT means a ref conflict", async () => {
    const idx = await t.owner<{ def: string }[]>`
      select indexdef as def from pg_indexes where schemaname = 'escrow' and tablename = 'keys'`;
    expect(idx.map((i) => i.def)).toEqual([expect.stringMatching(/UNIQUE INDEX keys_pkey .*\(ref\)/)]);
  });

  it("the app role cannot read, change or delete escrow", async () => {
    const w = wallet();
    await vault().escrow("wallet:a1", secretHandoff(w.hex), { evmAddress: w.address });
    const app = t.db.$client;
    await expect(app`select * from escrow.keys`).rejects.toThrow(/permission denied/);
    await expect(app`update escrow.keys set key_id = 'x'`).rejects.toThrow(/permission denied/);
    await expect(app`delete from escrow.keys`).rejects.toThrow(/permission denied/);
    await expect(app`truncate escrow.keys`).rejects.toThrow(/permission denied/);
    const [reader] = await t.owner<{ login: boolean; members: number; select: boolean; insert: boolean }[]>`
      select r.rolcanlogin as login,
        (select count(*)::int from pg_auth_members m where m.roleid = r.oid
          -- the escrow:verify drill tests (tools/escrow) grant a short-lived, pid-named login in this role
          and m.member::regrole::text not like 'escrow\_drill\_%') as members,
        has_table_privilege(r.oid, 'escrow.keys', 'SELECT') as select,
        has_table_privilege(r.oid, 'escrow.keys', 'INSERT') as insert
      from pg_roles r where r.rolname = 'settle_escrow_reader'`;
    expect(reader).toEqual({ login: false, members: 0, select: true, insert: false });
  });

  it("a DB failure returns unknown", async () => {
    const w = wallet();
    const broken = createDb(urlFor("settle_escrow_no_such_db", { name: APP_LOGIN, password: APP_PASSWORD }), { max: 1 });
    try {
      const v = createEscrowVault({ db: broken, publicKeyPem: k.publicKeyPem, keyId: k.keyId, clock: new FixedClock(NOW) });
      const r = await v.escrow("wallet:a1", secretHandoff(w.hex), { evmAddress: w.address });
      expect(r.kind).toBe("unknown");
    } finally {
      await broken.$client.end();
    }
  });

  it("refuses to start with a key id that is not the public key's fingerprint", () => {
    expect(() =>
      createEscrowVault({ db: t.db, publicKeyPem: k.publicKeyPem, keyId: `sha256:${"0".repeat(64)}`, clock: new FixedClock(NOW) }),
    ).toThrow(/fingerprint/);
  });

  it("no log line or outcome contains the key's hex", async () => {
    const logger = spyLogger();
    const seen: unknown[] = [];
    const w = wallet();
    const other = wallet();
    seen.push(await vault(logger).escrow("wallet:ok", secretHandoff(w.hex), { evmAddress: w.address }));
    seen.push(await vault(logger).escrow("wallet:mismatch", secretHandoff(w.hex), { evmAddress: other.address }));
    const broken = createDb(urlFor("settle_escrow_no_such_db", { name: APP_LOGIN, password: APP_PASSWORD }), { max: 1 });
    try {
      const v = createEscrowVault({ db: broken, publicKeyPem: k.publicKeyPem, keyId: k.keyId, clock: new FixedClock(NOW), ...(logger ? { logger } : {}) });
      seen.push(await v.escrow("wallet:down", secretHandoff(w.hex), { evmAddress: w.address }));
    } finally {
      await broken.$client.end();
    }
    expect(logger.lines.map((l) => l.event)).toEqual(expect.arrayContaining(["escrow.key_mismatch", "escrow.write_failed"]));
    const dump = (x: unknown) => JSON.stringify(x, (_k, v) => (v instanceof Error ? `${v.message} ${v.stack}` : v));
    for (const hex of [w.hex, w.hex.toUpperCase()]) {
      expect(dump(logger.lines)).not.toContain(hex);
      expect(dump(seen)).not.toContain(hex);
    }
  });
});
