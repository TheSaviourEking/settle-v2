import { describe, expect, it } from "vitest";
import { hiddenLineReader } from "./io.js";

const feedAll = (...chunks: string[]) => {
  const r = hiddenLineReader();
  let last: ReturnType<typeof r.feed> = { kind: "more" };
  for (const c of chunks) {
    last = r.feed(c);
    if (last.kind !== "more") break;
  }
  return last;
};

describe("hidden passphrase reader", () => {
  it("returns the line at the first newline and ignores what follows", () => {
    expect(feedAll("secret\rnext line\n")).toEqual({ kind: "line", value: "secret" });
    expect(feedAll("sec", "ret\n")).toEqual({ kind: "line", value: "secret" });
  });

  it("ignores escape sequences such as arrow keys", () => {
    expect(feedAll("ab\u001b[Dc\u001b[A\u001bOB\u001b[1;5Cd\n")).toEqual({ kind: "line", value: "abcd" });
    // A sequence split across chunks.
    expect(feedAll("ab\u001b", "[", "Cc\n")).toEqual({ kind: "line", value: "abc" });
  });

  it("handles backspace and control characters; Ctrl-C cancels", () => {
    expect(feedAll("abx\u007fc\u0001\n")).toEqual({ kind: "line", value: "abc" });
    expect(feedAll("abc\u0003")).toEqual({ kind: "cancel" });
  });

  it("a finished reader stays finished", () => {
    const r = hiddenLineReader();
    expect(r.feed("a\n")).toEqual({ kind: "line", value: "a" });
    expect(r.feed("b\n")).toEqual({ kind: "line", value: "a" });
  });
});
