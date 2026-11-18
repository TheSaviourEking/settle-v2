import { secretHandoff } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { redact } from "./redact.js";

describe("redact", () => {
  it("redacts keys that look like secrets", () => {
    const out = redact({
      privateKey: "0xabc", private_key: "x", clientSecret: "s", accessToken: "t", password: "p", codePepper: "pp",
      apiKey: "k", api_key: "k", authorization: "Bearer z", cookie: "a=b", pem: "-----", signature: "sig", keep: "ok",
    }) as Record<string, unknown>;
    for (const k of Object.keys(out)) expect(out[k]).toBe(k === "keep" ? "ok" : "[redacted]");
  });

  it("redacts the key `code` only when it is a sign-in code", () => {
    expect(redact({ code: "123456" })).toEqual({ code: "[redacted]" });
    expect(redact({ code: "1234" })).toEqual({ code: "[redacted]" });
    expect(redact({ code: "VALIDATION" })).toEqual({ code: "VALIDATION" });
    expect(redact({ code: "123456789" })).toEqual({ code: "123456789" });
  });

  it("masks account numbers to the last four", () => {
    expect(redact({ accountNumber: "0123456789", account_number: "9876543210" })).toEqual({
      accountNumber: "******6789",
      account_number: "******3210",
    });
  });

  it("masks emails inside strings", () => {
    expect(redact("sent to ada@okafor.studio today")).toBe("sent to a***@okafor.studio today");
  });

  it("masks Nigerian phone numbers", () => {
    expect(redact("call 0803 123 4417")).toBe("call +234******4417");
    expect(redact("call +2348031234417")).toBe("call +234******4417");
  });

  it("replaces 64-hex strings in free text but keeps txHash values", () => {
    const hex = "ab".repeat(32);
    expect(redact(`key ${hex} leaked`)).toBe("key [redacted-hex] leaked");
    expect(redact({ txHash: "0x" + hex, other: hex })).toEqual({ txHash: "0x" + hex, other: "[redacted-hex]" });
  });

  it("keeps SecretHandoff as [secret]", () => {
    expect(redact({ k: secretHandoff("hunter2") })).toEqual({ k: "[secret]" });
    expect(JSON.stringify(redact({ k: secretHandoff("hunter2") }))).not.toContain("hunter2");
  });

  it("recurses through arrays and nested objects", () => {
    expect(redact({ a: [{ token: "x" }, "ada@okafor.studio"] })).toEqual({ a: [{ token: "[redacted]" }, "a***@okafor.studio"] });
  });

  it("redacts Error messages and causes", () => {
    const err = new Error("failed for ada@okafor.studio", { cause: new Error("0803 123 4417") });
    const out = redact(err) as { name: string; message: string; cause: { message: string } };
    expect(out.name).toBe("Error");
    expect(out.message).toBe("failed for a***@okafor.studio");
    expect(out.cause.message).toBe("+234******4417");
  });

  it("does not throw on cycles", () => {
    const a: Record<string, unknown> = { name: "a" };
    a["self"] = a;
    expect(() => redact(a)).not.toThrow();
    expect((redact(a) as Record<string, unknown>)["self"]).toBe("[circular]");
  });

  it("passes primitives through", () => {
    expect(redact(5)).toBe(5);
    expect(redact(null)).toBe(null);
    expect(redact(undefined)).toBe(undefined);
  });
});
