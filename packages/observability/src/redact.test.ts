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

  it("masks bare 10-digit runs (NUBAN account numbers) in free text to the last four", () => {
    expect(redact("acct 0123456789 failed")).toBe("acct ******6789 failed");
    expect(redact("0123456789")).toBe("******6789");
    expect(redact({ note: "lookup 058/0123456789 timed out" })).toEqual({ note: "lookup 058/******6789 timed out" });
    expect(redact(new Error("bad acct 0123456789")) as { message: string }).toMatchObject({ message: "bad acct ******6789" });
    // Longer or shorter runs, and digits inside hex or other identifiers, are left alone.
    expect(redact("ref 012345678901 and 012345678")).toBe("ref 012345678901 and 012345678");
    expect(redact("addr 0xab0123456789cd")).toBe("addr 0xab0123456789cd");
    const hex = "0123456789".repeat(6) + "abcd";
    expect(redact(`key ${hex} leaked`)).toBe("key [redacted-hex] leaked");
    expect(redact({ txHash: `0x${hex}` })).toEqual({ txHash: `0x${hex}` });
    expect(redact("call +2348031234417")).toBe("call +234******4417");
  });

  it("masks bare 11-digit runs (BVN and NIN) in free text to the last four", () => {
    expect(redact("bvn 22345678901 not found")).toBe("bvn *******8901 not found");
    expect(redact({ note: "nin=12345678902" })).toEqual({ note: "nin=*******8902" });
    expect(redact(new Error("lookup failed for 22345678901")) as { message: string }).toMatchObject({ message: "lookup failed for *******8901" });
    // A Nigerian phone number keeps its own mask; longer runs and digits inside identifiers are left alone.
    expect(redact("call 08031234417")).toBe("call +234******4417");
    expect(redact("ref 223456789012 id a22345678901")).toBe("ref 223456789012 id a22345678901");
  });

  it("masks a value under a bvn, nin or id-number key to the last four, as account numbers are, even as a JSON number", () => {
    expect(redact({ bvn: "22345678901", nin: 12345678902, NIN: "12345678903", idNumber: "22345678904", id_number: "22345678905" })).toEqual({
      bvn: "*******8901",
      nin: "*******8902",
      NIN: "*******8903",
      idNumber: "*******8904",
      id_number: "*******8905",
    });
    // A non-scalar under those keys is redacted whole; a key that only names the kind keeps its value.
    expect(redact({ bvn: { raw: "x" }, kind: "nin", step: "identity" })).toEqual({ bvn: "[redacted]", kind: "nin", step: "identity" });
  });

  it("masks an 11-digit value under a number key (an ID beside its kind), and leaves other numbers alone", () => {
    expect(redact({ kind: "nin", number: "12345678901" })).toEqual({ kind: "nin", number: "*******8901" });
    expect(redact({ kind: "bvn", number: 22345678901 })).toEqual({ kind: "bvn", number: "*******8901" });
    expect(redact({ number: 3, Number: "42" })).toEqual({ number: 3, Number: "42" });
  });

  it("never throws: an unredactable value becomes [unredactable]", () => {
    expect(redact(new Date(Number.NaN))).toBe("[unredactable]");
    expect(redact({ at: new Date(Number.NaN), ok: 1 })).toEqual({ at: "[unredactable]", ok: 1 });
    const getter = Object.defineProperty({ ok: "a" }, "bad", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    expect(redact(getter)).toEqual({ ok: "a", bad: "[unredactable]" });
    const trap = () => {
      throw new Error("trap");
    };
    const hostile = new Proxy({}, { ownKeys: trap, has: trap, get: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap });
    expect(redact(hostile)).toBe("[unredactable]");
    expect(redact({ nested: [hostile, "x"] })).toEqual({ nested: ["[unredactable]", "x"] });
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(redact(proxy)).toBe("[unredactable]");
  });

  it("passes primitives through", () => {
    expect(redact(5)).toBe(5);
    expect(redact(null)).toBe(null);
    expect(redact(undefined)).toBe(undefined);
  });

  it("cuts the values on an indented params line too", () => {
    expect(redact("Failed query: insert into t\n    params: Adaeze,Okafor")).toBe("Failed query: insert into t\n    params: [redacted]");
    expect(redact('{"m":"Failed query: x\\n\\tparams: Adaeze"}')).not.toContain("Adaeze");
  });

  it.each([
    ['date/time field value out of range: "Adaeze"', 'date/time field value out of range: "[redacted]"'],
    ['malformed array literal: "{"Adaeze", "x"', 'malformed array literal: "[redacted]"'],
    ['value "Adaeze" is out of range for type integer', 'value "[redacted]" is out of range for type integer'],
  ])("cuts the value out of a database's words wherever they are: %s", (message, clean) => {
    expect(redact(message)).toBe(clean);
    expect(redact({ note: message })).toEqual({ note: clean });
    expect(redact(JSON.stringify({ message }))).not.toContain("Adaeze");
  });

  it.each([
    ['something new about "Adaeze "the" one": see "Okafor"', 'something new about "[redacted]"'],
    ['cannot read "Adaeze', 'cannot read "[redacted]"'],
    ['null value in column "name" of relation "users" violates not-null constraint', undefined],
    ['update or delete on table "users" violates foreign key constraint "sends_user_fk" on table "sends"', undefined],
    ['new row for relation "users" violates check constraint "name_len"', undefined],
  ])("cuts any quoted value from a database error's message and keeps names: %s", (message, clean = message) => {
    expect(redact(Object.assign(new Error(message), { name: "PostgresError" }))).toMatchObject({ message: clean });
    expect(redact({ severity: "ERROR", message })).toMatchObject({ message: clean });
  });

  it("leaves quoted words in any other error alone", () => {
    expect(redact(new Error('no route for "home"'))).toMatchObject({ message: 'no route for "home"' });
  });

  it("redacts the hint and the inner query of a database error", () => {
    const quoted = { hint: 'Perhaps you meant "Adaeze".', internal_query: "SELECT 'Adaeze'", internalQuery: "SELECT 'Adaeze'" };
    expect(redact({ name: "PostgresError", message: "x", ...quoted })).toMatchObject({ hint: "[redacted]", internal_query: "[redacted]", internalQuery: "[redacted]" });
    expect(redact({ hint: "press Continue" })).toEqual({ hint: "press Continue" });
  });

  it("redacts the whole detail and where of a database error, and keeps its code and message", () => {
    const fields = { code: "23505", detail: "Key (lower(name))=(Adaeze) conflicts with Adaeze.", where: "PL/pgSQL function f(Adaeze) line 3" };
    // As an error reporter flattens one.
    for (const flat of [{ name: "PostgresError", message: "duplicate key", ...fields }, { severity: "ERROR", message: "duplicate key", ...fields }]) {
      expect(redact(flat)).toMatchObject({ message: "duplicate key", code: "23505", detail: "[redacted]", where: "[redacted]" });
    }
    const cause = Object.assign(new Error("duplicate key for ada@okafor.studio"), { name: "PostgresError", ...fields });
    expect(redact(new Error("Failed query", { cause }))).toEqual({
      name: "Error",
      message: "Failed query",
      cause: { name: "PostgresError", message: "duplicate key for a***@okafor.studio", code: "23505" },
    });
  });

  it("keeps an error's code, but never one shaped like a sign-in code", () => {
    expect(redact(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toMatchObject({ code: "ECONNREFUSED" });
    expect(redact(Object.assign(new Error("x"), { code: "123456" }))).toMatchObject({ code: "[redacted]" });
  });
});
