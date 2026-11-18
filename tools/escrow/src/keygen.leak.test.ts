import { mkdtemp, readdir, rm, writeFile as realWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// A write that creates the file and then fails (a full disk, say): the temp file must still be removed.
let failOnCall = 0;
let calls = 0;
vi.mock("node:fs/promises", async (orig) => {
  const actual = await orig<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: (async (...args: Parameters<typeof actual.writeFile>) => {
      calls += 1;
      if (calls === failOnCall) {
        await actual.writeFile(args[0], "partial", args[2] as never);
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
      return actual.writeFile(...args);
    }) as typeof actual.writeFile,
  };
});

const { runKeygen } = await import("./keygen.js");

const PASS = "correct horse battery staple, offline";
let scratch: string;
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "settle-escrow-leak-"));
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe("escrow:keygen temp files", () => {
  it("a write that fails after creating its temp file leaves no temp file behind", async () => {
    for (const nth of [1, 2, 3]) {
      const out = join(scratch, `leak-${nth}`);
      await realWriteFile(join(scratch, "marker"), "x");
      calls = 0;
      failOnCall = nth;
      const err: string[] = [];
      const code = await runKeygen(["--out", out], {
        readPassphrase: async () => PASS,
        out: () => undefined,
        err: (l) => void err.push(l),
        networkInterfaces: () => ({}),
      });
      expect(code, `write ${nth}`).toBe(2);
      expect(err.join("\n")).toContain("nothing was written");
      // The directory this call created is gone too: nothing, not even a dotfile, is left.
      await expect(readdir(out), `write ${nth}`).rejects.toThrow(/ENOENT/);
    }
  });
});
