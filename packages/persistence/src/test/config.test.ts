import { describe, expect, it } from "vitest";
import { testDbNames } from "./config.js";

describe("testDbNames", () => {
  it("gives each package its own template and worker databases", () => {
    const a = testDbNames("@settle/persistence", "1");
    const b = testDbNames("@settle/application", "1");
    expect(a.template).not.toBe(b.template);
    expect(a.worker).not.toBe(b.worker);
    expect(a.worker).toBe("settle_test_settle_persistence_1");
    expect(a.template).toBe("settle_test_settle_persistence_template");
  });
  it("produces valid identifiers within the 63-byte limit", () => {
    const n = testDbNames("@Weird/Name-With.Chars-" + "x".repeat(80), "12");
    expect(n.worker).toMatch(/^[a-z0-9_]{1,63}$/);
    expect(n.template).toMatch(/^[a-z0-9_]{1,63}$/);
    expect(n.worker.endsWith("_12")).toBe(true);
  });
});
