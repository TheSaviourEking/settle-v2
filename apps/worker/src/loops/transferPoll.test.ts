import { FixedClock } from "@settle/fakes";
import type { Repos, UnitOfWork } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { useWorker } from "../testing/harness.js";
import { payoutDeps, payoutFakes, seedConfig, type PayoutFakes } from "../testing/payouts.js";
import { seedSend, transfer } from "../testing/transfers.js";
import { sendTransfer } from "@settle/application";
import { createTransferPoll } from "./transferPoll.js";

const h = useWorker();
let clock: FixedClock;
let fakes: PayoutFakes;

beforeEach(async () => {
  clock = new FixedClock(new Date());
  fakes = payoutFakes(clock);
  h.logs.length = 0;
  await seedConfig(h);
});

describe("transfer poll", () => {
  it("resolves an unknown send and completes a sent one in a pass, and still runs while sends are paused", async () => {
    const unknown = await seedSend(h, clock, fakes, { amount: "50.77" }); // moves the money, answers unknown
    const sent = await seedSend(h, clock, fakes, { amount: "20.00" });
    const deps = payoutDeps(h, clock, fakes);
    await sendTransfer(deps, unknown.transferId);
    await sendTransfer(deps, sent.transferId);
    expect((await transfer(h, unknown.transferId)).state).toBe("send_unknown");
    await h.t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values ('feature_flags', 2, ${h.t.owner.json({ payoutsPaused: false, offrampFromAccount: false, sendsPaused: true, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true })}, now() - interval '1 minute', 'seed', 'test')`;
    expect(await createTransferPoll(deps)()).toBe(true);
    expect((await transfer(h, unknown.transferId)).state).toBe("completed");
    expect((await transfer(h, sent.transferId)).state).toBe("completed");
  });

  it("one transfer's failure is logged with its id and serial, and the pass goes on", async () => {
    const bad = await seedSend(h, clock, fakes, { amount: "50.77" });
    const good = await seedSend(h, clock, fakes, { amount: "20.00" });
    const deps = payoutDeps(h, clock, fakes);
    await sendTransfer(deps, bad.transferId);
    await sendTransfer(deps, good.transferId);
    const badQuote = (await transfer(h, bad.transferId)).quoteId;
    const broken: UnitOfWork = {
      run: (fn) =>
        deps.uow.run((r) =>
          fn({ ...r, transfers: { ...r.transfers, getQuote: async (u, q) => (q === badQuote ? Promise.reject(new TypeError("boom")) : r.transfers.getQuote(u, q)) } } as Repos),
        ),
    };
    expect(await createTransferPoll({ ...deps, uow: broken })()).toBe(false);
    expect((await transfer(h, good.transferId)).state).toBe("completed");
    expect((await transfer(h, bad.transferId)).state).toBe("send_unknown");
    expect(h.logs.filter((l) => l.event === "transfer.poll")).toEqual([
      { event: "transfer.poll", sweep: "unknown", transferId: bad.transferId, serial: bad.serial, outcome: "error", errorName: "TypeError" },
    ]);
  });
});
