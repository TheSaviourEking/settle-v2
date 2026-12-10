import { describe, expect, it } from "vitest";
import { newRunId, runOf, runStartedAt, staleDatabases, testDbNames, usedComment } from "./config.js";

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
    // Distinct seconds: the time part alone tells the two ids apart (flake review M2).
    const t = Date.now();
    const a = testDbNames("@settle/persistence", "1", newRunId(t));
    const b = testDbNames("@settle/persistence", "1", newRunId(t + 1000));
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
    // Anchored: a run id outside a test database's name shape dates nothing.
    expect(runStartedAt("other_settle_test_x_r0abcdefxyz_1")).toBeNull();
    expect(runStartedAt("settle_test_x_r0abcdefxyz")).toBeNull();
  });
  it("takes the run id from its place in the name, never from a slug word that looks like one (M3)", () => {
    const n = testDbNames("@settle/rabcdefghijk-tools", "3", RUN);
    expect(n.worker).toContain("_rabcdefghijk_");
    for (const name of [n.template, n.worker, `${n.worker}_offline`, `${n.worker}_cfghist`]) expect(runOf(name)?.id, name).toBe(RUN);
  });
});

describe("staleDatabases (M3)", () => {
  const HOUR = 3_600_000;
  const now = Date.parse("2026-12-10T12:00:00Z");
  const old = testDbNames("@settle/api", "1", newRunId(now - 30 * HOUR));
  const fresh = testDbNames("@settle/web", "1", newRunId(now - HOUR));

  it("drops every database of a run neither started nor used within the day, and nothing else", () => {
    const rows = [
      { datname: old.template, note: null },
      { datname: old.worker, note: usedComment(now - 25 * HOUR) },
      { datname: `${old.worker}_offline`, note: null },
      { datname: fresh.template, note: null },
      { datname: "settle_test_without_a_run_id", note: null },
    ];
    expect(staleDatabases(rows, now, 24 * HOUR).sort()).toEqual([old.template, old.worker, `${old.worker}_offline`].sort());
  });

  it("keeps an old run that a live watch session used within the day: its template, clones and derived databases", () => {
    const rows = [
      { datname: old.template, note: usedComment(now - 2 * HOUR) },
      { datname: old.worker, note: usedComment(now - 30 * HOUR) },
      { datname: `${old.worker}_cfghist`, note: null },
    ];
    expect(staleDatabases(rows, now, 24 * HOUR)).toEqual([]);
  });

  it("an unreadable comment ages the run by its start alone", () => {
    expect(staleDatabases([{ datname: old.template, note: "settle-test used soon" }], now, 24 * HOUR)).toEqual([old.template]);
    expect(staleDatabases([{ datname: old.template, note: "something else" }], now, 24 * HOUR)).toEqual([old.template]);
  });
});
