import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import { LoginPasswordError, migrate, scramVerifier, setLoginPassword } from "./migrate.js";
import { useTestDb } from "./test/harness.js";

const t = useTestDb();
// A role of its own: the real login role is cluster-wide and shared with parallel test packages.
const ROLE = "settle_app_login_rotation_test";
// And for the admin login: never rotate the shared one here.
const ADMIN_ROLE = "settle_admin_login_migrate_test";
const ADMIN = { adminPassword: "admin-password", adminLoginRole: ADMIN_ROLE };

const canLogin = async (password: string): Promise<boolean> => {
  const u = new URL(t.ownerUrl);
  u.username = ROLE;
  u.password = password;
  const sql = postgres(u.toString(), { max: 1, onnotice: () => {}, connect_timeout: 5 });
  try {
    await sql`select 1`;
    return true;
  } catch {
    return false;
  } finally {
    await sql.end();
  }
};

afterAll(async () => {
  await t.owner.unsafe(`drop role if exists ${ROLE}`);
  await t.owner.unsafe(`drop role if exists ${ADMIN_ROLE}`);
});

describe("migrate", () => {
  it("re-sets the login password on every run", async () => {
    await migrate(t.ownerUrl, { appPassword: "first-password", loginRole: ROLE, ...ADMIN });
    expect(await canLogin("first-password")).toBe(true);
    await migrate(t.ownerUrl, { appPassword: "second-password", loginRole: ROLE, ...ADMIN });
    expect(await canLogin("second-password")).toBe(true);
    expect(await canLogin("first-password")).toBe(false);
  });
  it("a failing ALTER ROLE never leaks the password or the statement", async () => {
    const secret = "very-secret-password-0123456789";
    const failing = {
      unsafe: (q: string) => Promise.reject(new Error(`syntax error at or near "${q}"`)),
    };
    const err = await setLoginPassword(failing, ROLE, secret).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LoginPasswordError);
    const text = `${(err as Error).message}\n${(err as Error).stack ?? ""}\n${JSON.stringify(err)}`;
    expect(text).not.toContain(secret);
    expect(text).not.toContain("alter role");
    expect(text).not.toContain("SCRAM-SHA-256");
    expect((err as Error).cause).toBeUndefined();
  });
  it("sends a SCRAM verifier, never the plaintext", async () => {
    const seen: string[] = [];
    await setLoginPassword({ unsafe: (q) => (seen.push(q), Promise.resolve()) }, ROLE, "plain-password-xyz");
    expect(seen[0]).toContain("SCRAM-SHA-256$4096:");
    expect(seen[0]).not.toContain("plain-password-xyz");
    expect(scramVerifier("a", Buffer.alloc(16))).toMatch(/^SCRAM-SHA-256\$4096:[^$]+\$[^:]+:.+$/);
    expect(() => scramVerifier("pässword")).toThrow(/ASCII/);
  });
});
