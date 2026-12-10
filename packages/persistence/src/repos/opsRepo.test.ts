import { newId } from "@settle/contracts";
import { describe, expect, it } from "vitest";
import { useTestDb } from "../test/harness.js";

const t = useTestDb();
const at = (iso: string) => new Date(iso);
const LONG_AGO = "2026-01-01T00:00:00Z";

describe("opsRepo", () => {
  it("upserts heartbeats and reads them back", async () => {
    await t.uow.run((r) => r.ops.heartbeat("poll", at("2026-01-01T00:00:00Z")));
    await t.uow.run((r) => r.ops.heartbeat("poll", at("2026-01-01T00:01:00Z")));
    await t.uow.run((r) => r.ops.heartbeat("outbox", at("2026-01-01T00:00:30Z")));
    expect(await t.uow.run((r) => r.ops.heartbeats())).toEqual({ poll: at("2026-01-01T00:01:00Z"), outbox: at("2026-01-01T00:00:30Z") });
    await t.uow.run((r) => r.ops.ping());
  });

  it("purges only rows past each cutoff, in batches, and never touches the ledger", async () => {
    const userId = newId();
    await t.owner`insert into users (id, username, display_name) values (${userId}, 'ada', 'Ada')`;
    const cutoff = at("2026-01-10T00:00:00Z");
    const old = "2026-01-01T00:00:00Z";
    const fresh = "2026-01-20T00:00:00Z";
    for (const when of [old, old, old, fresh]) await t.owner`insert into rate_events (bucket, at) values ('b', ${when})`;
    for (const when of [old, fresh]) {
      await t.owner`insert into sign_in_codes (id, contact_kind, contact_value, code_hmac, expires_at) values (${newId()}, 'email', 'a@b.c', 'h', ${when})`;
      await t.owner`insert into sessions (id, user_id, token_sha256, user_agent, expires_at) values (${newId()}, ${userId}, ${newId()}, 'ua', ${when})`;
    }
    // Live by expiry but revoked long ago: also purged.
    await t.owner`insert into sessions (id, user_id, token_sha256, user_agent, expires_at, revoked_at) values (${newId()}, ${userId}, ${newId()}, 'ua', ${fresh}, ${old})`;

    // Batches of 2: three old rate events take two passes.
    expect(await t.uow.run((r) => r.ops.purgeBatch("rate_events", cutoff, 2))).toBe(2);
    expect(await t.uow.run((r) => r.ops.purgeBatch("rate_events", cutoff, 2))).toBe(1);
    expect(await t.uow.run((r) => r.ops.purgeBatch("sign_in_codes", cutoff, 1000))).toBe(1);
    expect(await t.uow.run((r) => r.ops.purgeBatch("sessions", cutoff, 1000))).toBe(2);

    const n = async (table: string) => (await t.owner.unsafe(`select count(*)::int as n from ${table}`))[0]?.n;
    expect([await n("rate_events"), await n("sign_in_codes"), await n("sessions")]).toEqual([1, 1, 1]);

    await expect(t.db.$client`delete from journal_entries`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`delete from outbox`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`delete from deposits`).rejects.toThrow(/permission denied/);
  });

  it("retention purges recon_observations older than 30 days", async () => {
    const run = newId();
    await t.owner`insert into recon_runs (id, label, trigger, started_at, status) values (${run}, 'REC-1', 'scheduled', ${LONG_AGO}, 'running')`;
    const now = at("2026-03-01T00:00:00Z");
    const cutoff = new Date(now.getTime() - 30 * 86_400_000);
    const obs = (subject: string, when: string) =>
      t.owner`insert into recon_observations (run_id, kind, subject_key, direction, amount, at) values (${run}, 'wallet_shortfall', ${subject}, 'shortfall', 1, ${when})`;
    await obs("a", LONG_AGO);
    await obs("b", LONG_AGO);
    await obs("c", "2026-02-15T00:00:00Z");
    expect(await t.uow.run((r) => r.ops.purgeBatch("recon_observations", cutoff, 1))).toBe(1);
    expect(await t.uow.run((r) => r.ops.purgeBatch("recon_observations", cutoff, 1000))).toBe(1);
    expect(await t.owner`select subject_key from recon_observations`).toEqual([{ subject_key: "c" }]);
    // The run and its cases are kept.
    expect(await t.owner`select count(*)::int as n from recon_runs`).toEqual([{ n: 1 }]);
  });
});
