import { existsSync } from "node:fs";
import type { NetworkInterfaceInfo } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";

export type Console = { out(line: string): void; err(line: string): void };

/** `--name value` and bare `--flag` options. Unknown options are an error, so a typo never silently drops a safety flag. */
export function parseArgs(
  argv: string[],
  spec: { values: readonly string[]; flags?: readonly string[] },
): { values: Record<string, string>; flags: Set<string> } | { error: string } {
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    const name = a.startsWith("--") ? a.slice(2) : undefined;
    if (name !== undefined && spec.flags?.includes(name)) {
      flags.add(name);
    } else if (name !== undefined && spec.values.includes(name)) {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) return { error: `--${name} needs a value` };
      values[name] = v;
    } else if (a === "--") {
      continue; // pnpm passes a separator through on some versions
    } else {
      return { error: `unknown argument ${JSON.stringify(a)}` };
    }
  }
  return { values, flags };
}

/** Interfaces with a non-loopback address: `os.networkInterfaces` lists an interface only while it is up. */
export function onlineInterfaces(list: NodeJS.Dict<NetworkInterfaceInfo[]>): string[] {
  return Object.entries(list)
    .filter(([, addrs]) => (addrs ?? []).some((a) => !a.internal))
    .map(([name]) => name)
    .sort();
}

/** Relative paths are relative to where the operator ran `pnpm`, not the repo root pnpm switches to. */
export const fromInvocation = (p: string, cwd = process.env.INIT_CWD ?? process.cwd()): string =>
  isAbsolute(p) ? p : resolve(cwd, p);

/** The nearest directory at or above `dir` that holds `.git` (a directory, or a worktree's file). */
export function gitWorkingTree(dir: string): string | undefined {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(resolve(d, ".git"))) return d;
    if (dirname(d) === d) return undefined;
  }
}

/** Postgres SQLSTATE or the error class: never the message, which may carry the connection URL. */
export function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/i.test(code)) return code;
  return e instanceof Error ? e.name : "unknown";
}

/**
 * Reads one line from the terminal with echo off. Refuses a non-TTY stdin: a passphrase piped
 * in from a file or a script ends up in shell history or on disk.
 */
export function promptHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) return Promise.reject(new Error("a terminal is required to enter the passphrase"));
  return new Promise((resolvePromise, reject) => {
    let value = "";
    const done = (err?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
      if (err) reject(err);
      else resolvePromise(value);
    };
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003" || ch === "\u0004") return done(new Error("cancelled"));
        if (ch === "\u007f" || ch === "\b") value = [...value].slice(0, -1).join("");
        else if (ch >= " ") value += ch;
      }
    };
    process.stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}
