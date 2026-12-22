import { newId } from "@settle/contracts";
import type { ChainObserver } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { runOutboxOnce } from "../loops/outbox.js";
import { enqueue, outboxRows, useWorker } from "../testing/harness.js";
import { RECON_RUN_TOPIC } from "@settle/application";

const h = useWorker();
const ADMIN = "0192f0a0-0000-7000-8000-0000000000a1";
const runs = () => h.t.owner<{ id: string; status: string; trigger: string; requested_by: string | null; started_at: Date | null }[]>`
  select id, status, trigger, requested_by, started_at from recon_runs order by requested_at, id`;

/** An observer that fails the test if the handler ever starts reading the chain (it must not run the reconciliation). */
const untouchable = new Proxy({} as ChainObserver, {
  get: () => () => {
    throw new Error("the recon.run handler must not run the reconciliation");
  },
});

beforeEach(async () => {
  await h.t.owner`delete from outbox`;
});

describe("recon.run", () => {
  it("the recon.run handler records a requested run and returns at once", async () => {
    const runId = newId();
    await enqueue(h, RECON_RUN_TOPIC, `recon:${runId}`, { runId, requestedBy: ADMIN });
    expect(await runOutboxOnce(h.deps({ observer: untouchable }))).toBe(1);
    expect(await runs()).toEqual([{ id: runId, status: "requested", trigger: "manual", requested_by: ADMIN, started_at: null }]);
    expect((await outboxRows(h, "recon.run"))[0]).toMatchObject({ status: "done", attempts: 0 });

    // A second delivery (or another request while one waits) completes and writes nothing.
    await enqueue(h, RECON_RUN_TOPIC, `recon:${runId}:again`, { runId, requestedBy: ADMIN });
    await enqueue(h, RECON_RUN_TOPIC, `recon:other`, { runId: newId(), requestedBy: ADMIN });
    expect(await runOutboxOnce(h.deps({ observer: untouchable }))).toBe(2);
    expect(await runs()).toHaveLength(1);
    expect((await outboxRows(h, "recon.run")).map((r) => r.status)).toEqual(["done", "done", "done"]);
  });

  it("a malformed payload dead-letters", async () => {
    await enqueue(h, RECON_RUN_TOPIC, "recon:bad", { runId: "not-a-uuid", requestedBy: ADMIN });
    await runOutboxOnce(h.deps());
    expect((await outboxRows(h, "recon.run"))[0]).toMatchObject({ status: "dead" });
    expect(await runs()).toEqual([]);
  });
});
