import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { UPLOAD_BODY_LIMIT, UPLOAD_PATHS } from "./rawBody.js";

const caddyfile = readFileSync(fileURLToPath(new URL("../../../../deploy/Caddyfile", import.meta.url)), "utf8");
/** Caddy's sizes: MB is 1000 x 1000 bytes, MiB 1024 x 1024. */
const bytes = (size: string): number => {
  const m = /^(\d+)(MB|MiB)$/.exec(size);
  if (!m) throw new Error(`unparsed size ${size}`);
  return Number(m[1]) * (m[2] === "MB" ? 1_000_000 : 1_048_576);
};

describe("the proxy admits what the api accepts", () => {
  it("Caddy's upload limit covers UPLOAD_BODY_LIMIT, on exactly the upload paths under /api", () => {
    const size = /request_body @upload \{\s*max_size (\S+)\s*\}/.exec(caddyfile)?.[1] ?? "";
    expect(bytes(size)).toBeGreaterThanOrEqual(UPLOAD_BODY_LIMIT);
    const paths = /@upload path ([^\n]+)\n/.exec(caddyfile)?.[1]?.split(" ") ?? [];
    expect(paths.sort()).toEqual([...UPLOAD_PATHS].map((p) => `/api${p}`).sort());
  });
});
