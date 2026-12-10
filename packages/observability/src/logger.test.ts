import type { ErrorReporter } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { createLogger } from "./logger.js";

const parse = (line: string | undefined): Record<string, unknown> => JSON.parse(line ?? "null") as Record<string, unknown>;

function setup() {
  const lines: string[] = [];
  const captured: Array<{ err: unknown; context: Record<string, unknown> | undefined }> = [];
  const reporter: ErrorReporter = { capture: (err, context) => void captured.push({ err, context }), message: () => {} };
  const log = createLogger({ service: "api", env: "ci", sink: (l) => void lines.push(l), reporter });
  return { lines, captured, log };
}

describe("createLogger", () => {
  it("writes one JSON line per call with ts, level, service, env, event and redacted fields", () => {
    const { lines, log } = setup();
    log.info("thing.happened", { token: "abc", n: 1 });
    expect(lines).toHaveLength(1);
    const line = parse(lines[0]);
    expect(line).toMatchObject({ level: "info", service: "api", env: "ci", event: "thing.happened", token: "[redacted]", n: 1 });
    expect(typeof line["ts"]).toBe("string");
    expect(Number.isNaN(Date.parse(line["ts"] as string))).toBe(false);
  });

  it("warn uses level warn", () => {
    const { lines, log } = setup();
    log.warn("w");
    expect(parse(lines[0])).toMatchObject({ level: "warn", event: "w" });
  });

  it("error logs the class name and redacted message, and captures once", () => {
    const { lines, captured, log } = setup();
    class BoomError extends Error {}
    const err = new BoomError("bad for ada@okafor.studio");
    log.error("job.failed", { id: "1" }, err);
    const line = parse(lines[0]);
    expect(line).toMatchObject({ level: "error", event: "job.failed", id: "1", errorName: "BoomError", errorMessage: "bad for a***@okafor.studio" });
    expect(captured).toHaveLength(1);
    expect(captured[0]?.err).toBe(err);
  });

  it("error without an err does not call the reporter", () => {
    const { captured, log } = setup();
    log.error("x");
    expect(captured).toHaveLength(0);
  });

  it("child merges fields", () => {
    const { lines, log } = setup();
    log.child({ requestId: "r1" }).child({ a: 1 }).info("e", { b: 2 });
    expect(parse(lines[0])).toMatchObject({ requestId: "r1", a: 1, b: 2 });
  });

  it("a throwing reporter never breaks logging", () => {
    const lines: string[] = [];
    const log = createLogger({ service: "worker", env: "ci", sink: (l) => void lines.push(l), reporter: { capture: () => { throw new Error("x"); }, message: () => {} } });
    expect(() => log.error("e", {}, new Error("y"))).not.toThrow();
    expect(lines).toHaveLength(1);
  });
});
