import { describe, expect, it } from "vitest";
import { useTestDb } from "./test/harness.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";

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

describe("migration 0038: notification_prefs", () => {
  it("the app role can write only its own columns", async () => {
    await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada')`;
    const sql = t.db.$client;
    expect(await codeOf(sql`insert into notification_prefs (user_id, updated_at) values (${ADA}, now())`)).toBe("ok");
    // The column defaults are what no row means.
    expect(await sql`select requests, limits, statement, hide_amounts from notification_prefs`).toEqual([
      { requests: true, limits: true, statement: true, hide_amounts: false },
    ]);
    expect(
      await codeOf(sql`update notification_prefs set requests = false, limits = false, statement = false, hide_amounts = true, updated_at = now() where user_id = ${ADA}`),
    ).toBe("ok");
    // Whose row it is cannot be changed, and a row is never removed.
    expect(await codeOf(sql`update notification_prefs set user_id = ${ADA} where user_id = ${ADA}`)).toBe("42501");
    expect(await codeOf(sql`delete from notification_prefs`)).toBe("42501");
    expect(await codeOf(sql`truncate notification_prefs`)).toBe("42501");
    const [open] = await t.owner<{ n: number }[]>`
      select count(*)::int as n from information_schema.role_table_grants where grantee = 'PUBLIC' and table_name = 'notification_prefs'`;
    expect(open?.n).toBe(0);
  });
});
