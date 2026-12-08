import { describe, expect, it } from "vitest";
import { sameSanctionsListVersion } from "./providers.js";

const v = (lastModified: string | null, digest: string | null = null, publishDate: string | null = null) => ({ lastModified, digest, publishDate });

describe("sameSanctionsListVersion", () => {
  it("is the same list only when both Last-Modified are set and equal, and set digests agree", () => {
    expect(sameSanctionsListVersion(v("a"), v("a"))).toBe(true);
    expect(sameSanctionsListVersion(v("a", "d1"), v("a"))).toBe(true);
    expect(sameSanctionsListVersion(v("a", "d1"), v("a", "d1", "12/07/2026"))).toBe(true);
    expect(sameSanctionsListVersion(v("a", "d1"), v("a", "d2"))).toBe(false);
    expect(sameSanctionsListVersion(v("a"), v("b"))).toBe(false);
  });

  it("a missing Last-Modified on either side, or no version at all, is never the same", () => {
    expect(sameSanctionsListVersion(v(null), v(null))).toBe(false);
    expect(sameSanctionsListVersion(v(null, "d"), v(null, "d"))).toBe(false);
    expect(sameSanctionsListVersion(v("a"), v(null))).toBe(false);
    expect(sameSanctionsListVersion(null, v("a"))).toBe(false);
    expect(sameSanctionsListVersion(v("a"), null)).toBe(false);
  });
});
