import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.js";
import { useTestDb } from "./test/harness.js";

const t = useTestDb();
// A role of its own: the real login role is cluster-wide and shared with parallel test packages.
const ROLE = "settle_app_login_rotation_test";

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
});

describe("migrate", () => {
  it("re-sets the login password on every run", async () => {
    await migrate(t.ownerUrl, { appPassword: "first-password", loginRole: ROLE });
    expect(await canLogin("first-password")).toBe(true);
    await migrate(t.ownerUrl, { appPassword: "second-password", loginRole: ROLE });
    expect(await canLogin("second-password")).toBe(true);
    expect(await canLogin("first-password")).toBe(false);
  });
});
