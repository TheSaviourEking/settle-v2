import { describe, expect, it } from "vitest";
import { createDrawQueue } from "./drawQueue";

/** A drawing that finishes when told to. */
function job(name: string, started: string[]) {
  let done!: (fail?: boolean) => void;
  const finished = new Promise<Response>((resolve, reject) => {
    done = (fail) => (fail ? reject(new Error(`${name} failed`)) : resolve(new Response(name)));
  });
  return { done: (fail?: boolean) => done(fail), draw: () => (started.push(name), finished) };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

function fill(n: number) {
  const started: string[] = [];
  const inSlot = createDrawQueue(2, 20);
  const jobs = Array.from({ length: n }, (_, i) => job(`j${i}`, started));
  const results = jobs.map((j) => inSlot(j.draw).catch((e: Error) => e));
  return { started, inSlot, jobs, results };
}

describe("createDrawQueue", () => {
  it("draws at most 2 at a time, first come first served", async () => {
    const { started, jobs, results } = fill(5);
    await tick();
    expect(started).toEqual(["j0", "j1"]);
    jobs[1]?.done();
    await tick();
    expect(started).toEqual(["j0", "j1", "j2"]);
    jobs[0]?.done();
    await tick();
    expect(started).toEqual(["j0", "j1", "j2", "j3"]);
    for (const j of jobs) j.done();
    await Promise.all(results);
    expect(started).toEqual(["j0", "j1", "j2", "j3", "j4"]);
  });

  it("releases the slot when a drawing throws, at once or later", async () => {
    const { started, inSlot, jobs, results } = fill(4);
    await tick();
    jobs[0]?.done(true);
    jobs[1]?.done(true);
    await tick();
    expect(started).toEqual(["j0", "j1", "j2", "j3"]);
    expect(await results[0]).toBeInstanceOf(Error);
    jobs[2]?.done();
    jobs[3]?.done();
    await Promise.all(results);
    const boom = (): Promise<Response> => {
      throw new Error("at once");
    };
    await expect(inSlot(boom)).rejects.toThrow("at once");
    await expect(inSlot(boom)).rejects.toThrow("at once");
    await expect((await inSlot(async () => new Response("after"))).text()).resolves.toBe("after");
  });

  it("answers the 23rd concurrent request with a 503 at once, without drawing it", async () => {
    const { started, inSlot, jobs, results } = fill(22);
    let drawn = false;
    const res = await inSlot(async () => ((drawn = true), new Response("no")));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(drawn).toBe(false);
    for (const j of jobs) j.done();
    expect((await Promise.all(results)).every((r) => r instanceof Response && r.status === 200)).toBe(true);
    expect(started).toHaveLength(22);
  });

  // Drawing holds the process's only thread, so a request that has arrived is not seen until the drawing lets go.
  it("lets requests that have already arrived join the line before it draws", async () => {
    const inSlot = createDrawQueue(2, 20);
    const arrivals = Array.from({ length: 40 }, () => new Promise<Response>((answer) => setImmediate(() => answer(inSlot(async () => new Response("drawn"))))));
    const statuses = (await Promise.all(arrivals)).map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(22);
    expect(statuses.filter((s) => s === 503)).toHaveLength(18);
  });
});
