import { expect } from "vitest";

/** Asserts `o` is a well-formed Outcome: ok carries a value, rejected a code and message, unknown evidence. */
export function expectWellFormedOutcome(o: unknown): void {
  const x = o as { kind?: string; code?: unknown; message?: unknown; evidence?: unknown; value?: unknown };
  expect(["ok", "rejected", "unknown"]).toContain(x.kind);
  if (x.kind === "ok") expect(x.value).toBeDefined();
  if (x.kind === "rejected") {
    expect(typeof x.code).toBe("string");
    expect(typeof x.message).toBe("string");
  }
  if (x.kind === "unknown") expect(typeof x.evidence).toBe("string");
}
