import { describe, expect, it } from "vitest";
import { returnPath, signInPath } from "./returnTo";

const HOSTILE = [
  "/settings",
  "/home",
  "/statements",
  "/statements/",
  "/statements/2026-11/",
  "/statements/2026-13",
  "/statements/2026-00",
  "/statements/2026-1",
  "/statements/2026-11/../../settings",
  "/statements/../settings",
  "/statements/2026-11?next=//evil.example",
  "/statements/2026-11#x",
  "/statements/2026-11\n",
  "\n/statements/2026-11",
  " /statements/2026-11",
  "/statements/2026-11@evil.example",
  "/STATEMENTS/2026-11",
  "/statements/２０２６-11",
  "//evil.example",
  "//evil.example/statements/2026-11",
  "/\\evil.example",
  "\\\\evil.example/statements/2026-11",
  "/%2f/evil.example",
  "%2Fstatements%2F2026-11",
  "/statements%2F2026-11",
  "/statements/%32026-11",
  "/statements/2026-11%00",
  "https://evil.example",
  "https://evil.example/statements/2026-11",
  "https:/statements/2026-11",
  "javascript:alert(1)",
  "javascript:/statements/2026-11",
  "",
];

describe("where sign-in leads", () => {
  it("is the statement that was asked for", () => {
    expect(returnPath("/statements/2026-11")).toBe("/statements/2026-11");
    expect(signInPath("/statements/2026-11")).toBe("/signin?next=/statements/2026-11");
  });
  it.each(HOSTILE)("is Home for anything else: %j", (asked) => {
    expect(returnPath(asked)).toBe("/home");
    expect(signInPath(asked)).toBe("/signin");
    // As the address gives it, and written so that reading the address decodes it once.
    expect(returnPath(new URLSearchParams(`next=${encodeURIComponent(asked)}`).get("next"))).toBe("/home");
  });
  it("is Home when nothing was asked for", () => {
    expect(returnPath(null)).toBe("/home");
    expect(returnPath(undefined)).toBe("/home");
  });
});
