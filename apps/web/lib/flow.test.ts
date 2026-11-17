import { describe, expect, it } from "vitest";
import { usernameRule } from "./flow";

describe("usernameRule", () => {
  it("accepts a valid username", () => expect(usernameRule("ada_o1")).toBeUndefined());
  it("asks for three characters", () => expect(usernameRule("ad")).toMatch(/3/));
  it("asks to start with a letter", () => expect(usernameRule("1ada")).toMatch(/letter/));
  it("rejects more than 20 characters", () => expect(usernameRule("a".repeat(21))).toBeDefined());
});
