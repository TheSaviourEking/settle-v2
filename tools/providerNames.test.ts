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

  // Contracts holds the notification copy and the API shapes the web shows. Its tests may name a provider, to
  // assert that the copy does not.
  it("never appear in contracts source", () => {
    const hits = source("packages/contracts/src")
      .filter((f) => NAMES.test(f) || NAMES.test(readFileSync(f, "latin1")))
      .map((f) => relative(root, f));
    expect(hits).toEqual([]);
  });

  // The api names a provider only in its webhook route path and its composition root, so it is not scanned whole:
  // every message it can send a client is. The error middleware's fixed messages, and each `new ApiError(...)`.
  it("never appear in an API error message", () => {
    const calls = source("apps/api/src").flatMap((f) => [...readFileSync(f, "utf8").matchAll(/new ApiError\(([^;]*)/g)].map((m) => ({ f: relative(root, f), text: m[1] ?? "" })));
    expect(calls.length).toBeGreaterThan(20);
    expect(calls.filter((c) => NAMES.test(c.text))).toEqual([]);
    expect(readFileSync(resolve(root, "apps/api/src/middleware/errors.ts"), "utf8")).not.toMatch(NAMES);
  });

  // `unwrap` shows a rejection's message to the client for any code it does not scrub, so an adapter writes its
  // own neutral text there.
  it("never appear in an adapter's rejection message", () => {
    const adapters = readdirSync(resolve(root, "packages"), { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.startsWith("adapter-"));
    const calls = adapters
      .flatMap((a) => source(`packages/${a.name}/src`))
      .flatMap((f) => [...readFileSync(f, "utf8").matchAll(/\brejected(?:<[^>]*>)?\(([^;]*)/g)].map((m) => ({ f: relative(root, f), text: m[1] ?? "" })));
    expect(calls.length).toBeGreaterThan(5);
    expect(calls.filter((c) => NAMES.test(c.text))).toEqual([]);
  });
});

/** The non-test TypeScript under `dir`: what ships. */
function source(dir: string): string[] {
  return files(resolve(root, dir)).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.split(/[\\/]/).includes("testing"));
}
