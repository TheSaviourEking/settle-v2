import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
// Build output, dependencies and test reports are not source.
const SKIP = new Set(["node_modules", "dist", ".next", ".next-e2e", ".turbo", "test-results", "playwright-report", "coverage"]);

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (SKIP.has(e.name)) return [];
    const p = join(dir, e.name);
    return e.isDirectory() ? files(p) : [p];
  });
}

// "ses" is too short a token to search for, so the Amazon SES adapter is covered by the dependency rule only.
// "resend" is left out even with word boundaries: it is ordinary English and code ("Resend code", `resend()`).
const NAMES = /onswitch|alchemy|zeptomail|brevo|dojah|chainalysis|termii|twilio|ofac/i;

/**
 * The provider's name may appear in env key names (config) and in its webhook route path (the api),
 * never in UI copy or in domain or application code. This checks the places it must never be.
 */
describe("provider names", () => {
  it.each(["packages/domain", "packages/application", "apps/web"])("never appear under %s", (dir) => {
    const hits = files(resolve(root, dir))
      .filter((f) => NAMES.test(f) || NAMES.test(readFileSync(f, "latin1")))
      .map((f) => relative(root, f));
    expect(hits).toEqual([]);
  });
});
