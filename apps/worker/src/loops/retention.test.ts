import { FixedClock } from "@settle/fakes";
import { newId } from "@settle/contracts";
import { describe, expect, it } from "vitest";
import { useWorker } from "../testing/harness.js";
import { runRetentionOnce } from "./retention.js";

const h = useWorker();
const NOW = new Date("2026-06-01T00:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const H = 3_600_000;
const D = 24 * H;

describe("retention loop", () => {
  it("deletes only rows past each cutoff (48h / 7d / 30d, recovery attempts and recon observations 30d), keeps the rest, and the ledger stays non-deletable", async () => {
    const o = h.t.owner;
    const userId = newId();
    await o`insert into users (id, username, display_name) values (${userId}, 'ada', 'Ada')`;
    // rate_events: refunded or not, older than 48h goes.
    await o`insert into rate_events (bucket, at, refunded_at) values ('b', ${ago(49 * H)}, null), ('b', ${ago(49 * H)}, ${ago(48 * H)}), ('b', ${ago(47 * H)}, null)`;
    // sign_in_codes: expired more than 7 days ago.
    for (const when of [ago(8 * D), ago(6 * D), ago(-1 * D)]) {
      await o`insert into sign_in_codes (id, contact_kind, contact_value, code_hmac, expires_at) values (${newId()}, 'email', 'a@b.c', 'h', ${when})`;
    }
    // step_up_codes: expired more than 7 days ago.
    for (const when of [ago(8 * D), ago(6 * D)]) {
      await o`insert into step_up_codes (id, user_id, purpose, subject_id, code_hmac, expires_at) values (${newId()}, ${userId}, 'cash_out', 'q', 'h', ${when})`;
    }
    // sessions: expired or revoked more than 30 days ago.
    const sess = (expires: string, revoked: string | null) =>
      o`insert into sessions (id, user_id, token_sha256, user_agent, expires_at, revoked_at) values (${newId()}, ${userId}, ${newId()}, 'ua', ${expires}, ${revoked})`;
    await sess(ago(31 * D), null);
    await sess(ago(-10 * D), ago(31 * D));
    await sess(ago(29 * D), null);
    await sess(ago(-10 * D), ago(29 * D));
    await sess(ago(-10 * D), null);

    // recovery_attempts: expired more than 30 days ago.
    for (const when of [ago(31 * D), ago(29 * D)]) {
      await o`insert into recovery_attempts (id, token_sha256, step, expires_at) values (${newId()}, ${newId()}, 'bank', ${when})`;
    }

    // recon_observations: older than RECON_OBSERVATION_RETENTION_MS (30 days) by `at`.
    const runId = newId();
    await o`insert into recon_runs (id, label, trigger, status, started_at) values (${runId}, 'REC-old', 'scheduled', 'running', ${ago(31 * D)})`;
    for (const [subject, when] of [["s1", ago(31 * D)], ["s2", ago(29 * D)]] as const) {
      await o`insert into recon_observations (run_id, kind, subject_key, direction, amount, at) values (${runId}, 'wallet_shortfall', ${subject}, 'shortfall', 1, ${when})`;
    }

    const deps = h.deps({ clock: new FixedClock(NOW) });
    expect(await runRetentionOnce(deps)).toEqual({ rate_events: 2, sign_in_codes: 1, step_up_codes: 1, sessions: 2, recovery_attempts: 1, recon_observations: 1 });
    const n = async (t: string) => (await o.unsafe(`select count(*)::int as n from ${t}`))[0]?.n;
    expect([await n("rate_events"), await n("sign_in_codes"), await n("step_up_codes"), await n("sessions"), await n("recovery_attempts"), await n("recon_observations")]).toEqual([1, 2, 1, 3, 1, 1]);

    // Idempotent.
    expect(await runRetentionOnce(deps)).toEqual({ rate_events: 0, sign_in_codes: 0, step_up_codes: 0, sessions: 0, recovery_attempts: 0, recon_observations: 0 });
    await expect(h.t.db.$client`delete from journal_entries`).rejects.toThrow(/permission denied/);
  });
});
