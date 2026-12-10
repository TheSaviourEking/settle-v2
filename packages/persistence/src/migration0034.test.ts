import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useTestDb } from "./test/harness.js";

const t = useTestDb();

async function dbError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  return "no error";
}

/** A bare attempt at the bank step, inserted by the owner. */
async function attempt(): Promise<string> {
  const id = randomUUID();
  await t.owner`insert into recovery_attempts (id, token_sha256, step, expires_at) values (${id}, ${randomUUID()}, 'awaiting_review', now() + interval '1 hour')`;
  return id;
}
const releasedAt = async (id: string) =>
  (await t.owner<{ released_at: Date | null }[]>`select released_at from recovery_attempts where id = ${id}`)[0]?.released_at ?? null;

describe("migration 0034 (M5): ops_audit unfreeze rows are the owner's", () => {
  const audit = (action: string) => ({ id: randomUUID(), at: new Date().toISOString(), actor: "x", action, subject_id: randomUUID(), note: null });

  it("the app role cannot append an unfreeze row in any spelling", async () => {
    for (const action of ["unfreeze", "unfreeze:release-recovery", "unfreeze:read-contacts", "UNFREEZE", " Unfreeze"]) {
      const a = audit(action);
      expect(await dbError(t.db.$client`insert into ops_audit ${t.db.$client(a)}`), action).toMatch(/only ops can audit an unfreeze/);
    }
    expect((await t.owner`select 1 from ops_audit`).length).toBe(0);
  });

  it("the app role still appends other rows, and the owner appends unfreeze rows", async () => {
    await t.db.$client`insert into ops_audit ${t.db.$client(audit("kyc:decide:read"))}`;
    await t.owner`insert into ops_audit ${t.owner(audit("unfreeze"))}`;
    expect((await t.owner<{ action: string }[]>`select action from ops_audit order by action`).map((r) => r.action)).toEqual(["kyc:decide:read", "unfreeze"]);
  });
});

describe("migration 0034 (M5): released_at is set once, by the owner only", () => {
  it("the app role can neither set released_at nor insert a released attempt", async () => {
    const id = await attempt();
    // Refused by the column grant (0031) or the trigger: either way the app never releases an attempt.
    expect(await dbError(t.db.$client`update recovery_attempts set released_at = now() where id = ${id}`)).toMatch(/permission denied|only ops can release/);
    expect(await releasedAt(id)).toBeNull();
    const row = { id: randomUUID(), token_sha256: randomUUID(), step: "awaiting_review", expires_at: new Date(Date.now() + 3_600_000).toISOString(), released_at: new Date().toISOString() };
    expect(await dbError(t.db.$client`insert into recovery_attempts ${t.db.$client(row)}`)).toMatch(/only ops can release a recovery attempt/);
    // An insert without a release still works.
    const { released_at: _, ...plain } = row;
    await t.db.$client`insert into recovery_attempts ${t.db.$client(plain)}`;
  });

  it("the app role cannot clear or move a release through a grant it may hold later", async () => {
    const id = await attempt();
    await t.owner`update recovery_attempts set released_at = '2026-01-01' where id = ${id}`;
    // Grant the column for this test only: the trigger, not the grant, must hold.
    await t.owner`grant update (released_at) on recovery_attempts to settle_app`;
    try {
      expect(await dbError(t.db.$client`update recovery_attempts set released_at = null where id = ${id}`)).toMatch(/set once/);
      const fresh = await attempt();
      expect(await dbError(t.db.$client`update recovery_attempts set released_at = now() where id = ${fresh}`)).toMatch(/only ops can release a recovery attempt/);
      expect(await releasedAt(fresh)).toBeNull();
    } finally {
      await t.owner`revoke update (released_at) on recovery_attempts from settle_app`;
    }
  });

  it("the owner sets it once and can never move or clear it", async () => {
    const id = await attempt();
    await t.owner`update recovery_attempts set released_at = '2026-01-01' where id = ${id}`;
    expect(await dbError(t.owner`update recovery_attempts set released_at = '2026-02-01' where id = ${id}`)).toMatch(/set once/);
    expect(await dbError(t.owner`update recovery_attempts set released_at = null where id = ${id}`)).toMatch(/set once/);
    expect((await releasedAt(id))?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    // An unrelated update of the row is untouched by the guard.
    await t.owner`update recovery_attempts set step = 'done' where id = ${id}`;
  });
});
