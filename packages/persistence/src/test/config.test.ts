import { describe, expect, it } from "vitest";
import { newRunId, runStartedAt, testDbNames } from "./config.js";

const RUN = "r0abcdefxyz";

describe("testDbNames", () => {
  it("gives each package its own template and worker databases", () => {
    const a = testDbNames("@settle/persistence", "1", RUN);
    const b = testDbNames("@settle/application", "1", RUN);
    expect(a.template).not.toBe(b.template);
    expect(a.worker).not.toBe(b.worker);
    expect(a.worker).toBe("settle_test_settle_persistence_r0abcdefxyz_1");
    expect(a.template).toBe("settle_test_settle_persistence_r0abcdefxyz_template");
    expect(a.prefix).toBe("settle_test_settle_persistence_r0abcdefxyz");
  });
  it("gives each run of one package its own databases, so concurrent runs never drop each other's", () => {
    const a = testDbNames("@settle/persistence", "1", newRunId());
    const b = testDbNames("@settle/persistence", "1", newRunId());
    expect(a.template).not.toBe(b.template);
    expect(a.worker).not.toBe(b.worker);
    for (const n of [a, b]) {
      expect(n.template.startsWith(`${n.prefix}_`)).toBe(true);
      expect(n.worker.startsWith(`${n.prefix}_`)).toBe(true);
    }
  });
  it("produces valid identifiers within the 63-byte limit", () => {
    const n = testDbNames("@Weird/Name-With.Chars-" + "x".repeat(80), "12", RUN);
    expect(n.worker).toMatch(/^[a-z0-9_]{1,63}$/);
    expect(n.template).toMatch(/^[a-z0-9_]{1,63}$/);
    expect(n.worker.endsWith(`_${RUN}_12`)).toBe(true);
    expect(n.template.endsWith(`_${RUN}_template`)).toBe(true);
  });
  it("refuses to name a database outside a run", () => {
    expect(() => testDbNames("@settle/persistence", "1", "")).toThrow(/SETTLE_TEST_RUN_ID/);
  });
});

describe("runStartedAt", () => {
  it("dates a run's databases from their names, so leftovers can be aged", () => {
    const at = Date.parse("2026-12-08T10:00:00.750Z");
    const n = testDbNames("@settle/persistence", "2", newRunId(at));
    for (const name of [n.template, n.worker, `${n.worker}_offline`]) expect(runStartedAt(name)).toEqual(new Date("2026-12-08T10:00:00Z"));
  });
  it("leaves names without a run id alone", () => {
    expect(runStartedAt("settle_test_settle_persistence_1")).toBeNull();
    expect(runStartedAt("settle")).toBeNull();
  });
});
