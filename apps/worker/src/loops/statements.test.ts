import { newId } from "@settle/contracts";
import { depositAt } from "@settle/persistence/testing";
import { describe, expect, it } from "vitest";
import { dbNow, outboxRows, useWorker } from "../testing/harness.js";
import { runOutboxOnce } from "./outbox.js";
import { createStatements } from "./statements.js";

const h = useWorker();

/** The Lagos month before `at`'s, and a time inside it. */
function lastMonth(at: Date): { month: string; inside: string } {
  const d = new Date(at.getTime() + 3_600_000);
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 15, 12));
  return { month: start.toISOString().slice(0, 7), inside: start.toISOString() };
}

async function paidUser(username: string, inside: string): Promise<string> {
  const id = newId();
  await h.t.owner`insert into users (id, username, display_name, created_at) values (${id}, ${username}, ${username}, '2026-01-01T00:00:00Z')`;
  await h.t.owner`insert into contacts (kind, value, user_id) values ('email', ${`${username}@example.com`}, ${id})`;
  await depositAt(h.t.owner, inside, { userId: id, amount: 1_000_000n });
  return id;
}

describe("the statement loop", () => {
  it("queues each person once per month, across restarts and two workers, and the email is sent once", async () => {
    // Inside the send window of the real month: 12:00 Lagos on the 5th. The outbox is claimed on the database's clock.
    const real = await dbNow(h);
    const now = new Date(Date.UTC(real.getUTCFullYear(), real.getUTCMonth(), 5, 11));
    const { month, inside } = lastMonth(now);
    const ids = [await paidUser("ada", inside), await paidUser("bob", inside)].sort();
    const deps = h.deps({ clock: { now: () => now } });
    // Two workers at once, then each again after a restart.
    await Promise.all([createStatements(deps)(), createStatements(deps)()]);
    await Promise.all([createStatements(deps)(), createStatements(deps)()]);
    expect((await outboxRows(h, "notify.statement")).map((r) => r.key).sort()).toEqual(ids.map((id) => `statement:${id}:${month}`));
    const before = (await h.notifier.sent()).filter((m) => m.template === "monthly_statement").length;
    while ((await runOutboxOnce(deps, () => false, { only: ["notify.statement"] })) > 0);
    await createStatements(h.deps({ clock: { now: () => new Date(now.getTime() + 120_000) } }))();
    while ((await runOutboxOnce(deps, () => false, { only: ["notify.statement"] })) > 0);
    const sent = (await h.notifier.sent()).filter((m) => m.template === "monthly_statement").slice(before);
    expect(sent.map((m) => m.to).sort()).toEqual(["ada@example.com", "bob@example.com"]);
    expect((await outboxRows(h, "notify.statement")).map((r) => r.status)).toEqual(["done", "done"]);
  });
});
