import { afterAll, beforeEach } from "vitest";
import { StallWatch, TICK_MS } from "./stallWatch.js";

/**
 * Vitest setup file for the database-testing packages: when a test fails after its process stopped running for 10 s
 * or more (a host or Docker VM freeze, not the test's own work), it says so, `host stall: Ns`, next to the failure.
 * Silent otherwise. Real clocks are taken before any test can install fake timers.
 */
const realNow = Date.now;
const realPerf = performance.now.bind(performance);
const watch = new StallWatch(() => realNow(), realPerf);
const timer = setInterval(() => watch.tick(), TICK_MS);
timer.unref();

beforeEach((ctx) => {
  const started = watch.mark();
  ctx.onTestFailed(() => {
    const ms = watch.longestSince(started);
    if (ms > 0) console.error(`host stall: ${Math.round(ms / 1000)}s while "${ctx.task.name}" ran (the process was frozen, not working)`);
  });
});

afterAll(() => clearInterval(timer));
