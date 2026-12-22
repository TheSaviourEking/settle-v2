import { describe, expect, it } from "vitest";
import { navFor } from "./nav";

describe("navFor", () => {
  it.each([
    ["/home", "/home"],
    ["/activity/STL-4Q7K-2291", "/home"],
    ["/share", "/home"],
    ["/cash-out", "/cash-out"],
    ["/requests/new", "/requests"],
    ["/links/new", "/requests"],
    ["/settings/verify/tier3", "/settings"],
  ])("%s belongs to %s", (path, item) => expect(navFor(path)).toBe(item));

  it("matches whole path segments only", () => {
    expect(navFor("/sender")).toBeUndefined();
    expect(navFor("/")).toBeUndefined();
  });
});
