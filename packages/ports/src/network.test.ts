import { describe, expect, it } from "vitest";
import { neverConnected } from "./network.js";

const err = (props: object) => Object.assign(new Error("x"), props);
const fetchFailed = (cause: unknown) => new TypeError("fetch failed", { cause });

describe("neverConnected", () => {
  it("is true when no connection was made", () => {
    for (const cause of [
      err({ code: "ECONNREFUSED", syscall: "connect" }),
      err({ code: "EHOSTUNREACH", syscall: "connect" }),
      err({ code: "ENOTFOUND", syscall: "getaddrinfo" }),
      err({ code: "EAI_AGAIN", syscall: "getaddrinfo" }),
      err({ code: "UND_ERR_CONNECT_TIMEOUT" }),
      Object.assign(new AggregateError([err({ code: "ECONNREFUSED", syscall: "connect" }), err({ code: "ETIMEDOUT", syscall: "connect" })]), { code: "ECONNREFUSED" }),
    ]) {
      expect(neverConnected(cause)).toBe(true);
      expect(neverConnected(fetchFailed(cause))).toBe(true);
    }
  });

  it("is false for anything that may have been sent", () => {
    for (const e of [
      err({ code: "ECONNRESET", syscall: "read" }),
      err({ code: "ETIMEDOUT", syscall: "read" }),
      err({ code: "UND_ERR_SOCKET" }),
      err({ code: "UND_ERR_HEADERS_TIMEOUT" }),
      new AggregateError([err({ code: "ECONNREFUSED" }), err({ code: "ECONNRESET", syscall: "read" })]),
      new AggregateError([]),
      err({ name: "TimeoutError" }),
      new Error("x"),
      "ECONNREFUSED",
      null,
      undefined,
    ]) {
      expect(neverConnected(e)).toBe(false);
      expect(neverConnected(fetchFailed(e))).toBe(false);
    }
    const loop = err({});
    (loop as { cause?: unknown }).cause = loop;
    expect(neverConnected(loop)).toBe(false);
  });

  it("knows what this runtime's fetch throws", async () => {
    const refused = await fetch("http://127.0.0.1:59871/", { method: "POST", body: "x" }).catch((e: unknown) => e);
    expect(neverConnected(refused)).toBe(true);
  });
});
