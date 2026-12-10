import { describe, expect, it } from "vitest";
import { StallWatch } from "./stallWatch.js";

/** Wall and monotonic clocks the test moves by hand. */
function clocks() {
  const c = { wall: 1_000_000, mono: 500 };
  const watch = new StallWatch(() => c.wall, () => c.mono);
  const pass = (ms: number, { wallOnly = false } = {}) => {
    c.wall += ms;
    if (!wallOnly) c.mono += ms;
  };
  return { watch, pass };
}

describe("StallWatch", () => {
  it("reports nothing while the ticks come on time", () => {
    const { watch, pass } = clocks();
    const started = watch.mark();
    for (let i = 0; i < 30; i++) {
      pass(1_050);
      watch.tick();
    }
    expect(watch.longestSince(started)).toBe(0);
  });

  it("reports a frozen process: a tick 12 s late", () => {
    const { watch, pass } = clocks();
    const started = watch.mark();
    pass(1_000);
    watch.tick();
    pass(13_000);
    watch.tick();
    pass(1_000);
    watch.tick();
    expect(watch.longestSince(started)).toBe(12_000);
  });

  it("reports a sleeping host, where only the wall clock moved", () => {
    const { watch, pass } = clocks();
    const started = watch.mark();
    pass(31_000, { wallOnly: true });
    watch.tick();
    expect(watch.longestSince(started)).toBe(30_000);
  });

  it("reports a stall still going on when the failure is handled (the test's timer fired before the watch's tick)", () => {
    const { watch, pass } = clocks();
    const started = watch.mark();
    pass(70_000);
    expect(watch.longestSince(started)).toBe(69_000);
  });

  it("does not blame a test that started after the stall, before the watch's late tick", () => {
    const { watch, pass } = clocks();
    pass(12_000); // the previous test froze the process; no tick has run since
    const started = watch.mark();
    pass(5);
    expect(watch.longestSince(started)).toBe(0);
  });

  it("ignores a stall that ended before the test started", () => {
    const { watch, pass } = clocks();
    pass(20_000);
    watch.tick();
    pass(1_000);
    watch.tick();
    const started = watch.mark();
    pass(1_000);
    watch.tick();
    expect(watch.longestSince(started)).toBe(0);
  });
});
