import { ok, rejected, unknown } from "@settle/contracts";
import type { AddressWatcher } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { runOutboxOnce } from "../loops/outbox.js";
import { enqueue, outboxRows, useWorker } from "../testing/harness.js";
import { ADDRESS_WATCH_MAX_ATTEMPTS } from "./addressWatch.js";

const h = useWorker();
const ADDR = `0x${"ab".repeat(20)}`;
const seed = async () => {
  await h.t.owner`delete from outbox`;
  await enqueue(h, "address.watch", `watch:base:${ADDR}`, { chain: "base", address: ADDR });
};
const via = (watch: AddressWatcher["watch"]) => h.deps({ watcher: { watch } });

describe("address.watch outcomes", () => {
  it("ok registers the address and completes", async () => {
    await seed();
    const seen: Array<[string, string[]]> = [];
    await runOutboxOnce(via(async (c, a) => (seen.push([c, a]), ok(undefined))));
    expect(seen).toEqual([["base", [ADDR]]]);
    expect((await outboxRows(h))[0]).toMatchObject({ status: "done", attempts: 0 });
  });

  it("unknown fails with backoff, then dead-letters at the max", async () => {
    await seed();
    await runOutboxOnce(via(async () => unknown("timeout")));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "pending", attempts: 1 });
    await h.t.owner`update outbox set attempts = ${ADDRESS_WATCH_MAX_ATTEMPTS - 1}, available_at = now()`;
    await runOutboxOnce(via(async () => unknown("timeout")));
    expect((await outboxRows(h))[0]).toMatchObject({ status: "dead", attempts: ADDRESS_WATCH_MAX_ATTEMPTS });
  });

  it("rejected dead-letters at once with the code", async () => {
    await seed();
    await runOutboxOnce(via(async () => rejected("PROVIDER_UNAVAILABLE", "vendor text")));
    const [row] = await outboxRows(h);
    expect(row).toMatchObject({ status: "dead" });
    expect(JSON.stringify(row)).toContain("PROVIDER_UNAVAILABLE");
    expect(JSON.stringify(row)).not.toContain("vendor text");
  });

  it("a malformed payload dead-letters", async () => {
    await h.t.owner`delete from outbox`;
    await enqueue(h, "address.watch", "watch:bad", { chain: "mars", address: "" });
    await runOutboxOnce(h.deps());
    expect((await outboxRows(h))[0]).toMatchObject({ status: "dead" });
  });
});
