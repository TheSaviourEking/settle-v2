import { describe, expect, it } from "vitest";
import { useTestDb } from "./test/harness.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const SESSION = "0192f0a0-0000-7000-8000-000000000002";

/** The SQLSTATE of a failure (drizzle wraps the driver's error in `cause`), else "ok". */
async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string }; message?: string };
    return err.cause?.code ?? err.code ?? `no code: ${err.message ?? String(e)}`;
  }
  return "ok";
}

describe("migration 0040: devices", () => {
  it("the app role adds a device and marks it forgotten, and nothing more", async () => {
    await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada')`;
    await t.owner`insert into sessions (id, user_id, token_sha256, user_agent, expires_at) values (${SESSION}, ${ADA}, 'x', 'ua', '2100-01-01')`;
    const sql = t.db.$client;
    const hash = "a".repeat(64);
    expect(await codeOf(sql`insert into user_devices (user_id, device_sha256, first_seen_at) values (${ADA}, ${hash}, now())`)).toBe("ok");
    expect(await codeOf(sql`insert into user_devices (user_id, device_sha256, first_seen_at) values (${ADA}, 'short', now())`)).toBe("23514");
    expect(await codeOf(sql`update user_devices set forgotten_at = now()`)).toBe("ok");
    expect(await codeOf(sql`update user_devices set first_seen_at = now()`)).toBe("42501");
    expect(await codeOf(sql`delete from user_devices`)).toBe("42501");
    // Both hashes are written with the session and never after.
    expect(await codeOf(sql`update sessions set not_me_sha256 = ${hash} where id = ${SESSION}`)).toBe("42501");
    expect(await codeOf(sql`update sessions set device_sha256 = ${hash} where id = ${SESSION}`)).toBe("42501");
    expect(await codeOf(t.owner`update sessions set device_sha256 = 'short' where id = ${SESSION}`)).toBe("23514");
    const [open] = await t.owner<{ n: number }[]>`
      select count(*)::int as n from information_schema.role_table_grants where grantee = 'PUBLIC' and table_name = 'user_devices'`;
    expect(open?.n).toBe(0);
  });
});
