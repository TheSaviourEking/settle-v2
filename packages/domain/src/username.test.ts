import { describe, expect, it } from "vitest";
import { validateUsername } from "./username.js";

describe("validateUsername", () => {
  it("lowercases and accepts valid names", () => {
    expect(validateUsername("Ada")).toEqual({ ok: true, username: "ada" });
    expect(validateUsername("ada_okonkwo")).toEqual({ ok: true, username: "ada_okonkwo" });
    expect(validateUsername("a".repeat(20))).toEqual({ ok: true, username: "a".repeat(20) });
  });
  it.each(["a", "ab", "settle", "Admin", "9ada", "_ada", "ada-x", "ada x", " ada", "", "a".repeat(21)])(
    "rejects %j",
    (raw) => {
      expect(validateUsername(raw)).toEqual({ ok: false, code: "USERNAME_INVALID" });
    },
  );
  it("rejects every reserved name", () => {
    for (const r of "admin api app about check help legal login pay pricing privacy r security settle signin signup support terms www home links requests send cashout settings recover activity receipts me account wallet dashboard".split(" ")) {
      expect(validateUsername(r).ok).toBe(false);
    }
  });
});
