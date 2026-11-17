import { usd } from "@settle/contracts";
import { describe, expect, it } from "vitest";
import { matchIntent } from "./match.js";

const T0 = new Date("2026-11-16T10:00:00Z");
const at = (min: number): Date => new Date(T0.getTime() + min * 60_000);
const intent = (id: string, amount: bigint, createdMin: number, expiresMin: number) => ({
  id,
  amount: usd(amount),
  createdAt: at(createdMin),
  expiresAt: at(expiresMin),
});

describe("matchIntent", () => {
  it("matches exact amount within window", () => {
    expect(matchIntent([intent("a", 5_000_000n, 0, 120)], { amount: usd(5_000_000n), at: at(30) })).toBe("a");
  });

  it("includes both window bounds", () => {
    const open = [intent("a", 5_000_000n, 0, 120)];
    expect(matchIntent(open, { amount: usd(5_000_000n), at: at(0) })).toBe("a");
    expect(matchIntent(open, { amount: usd(5_000_000n), at: at(120) })).toBe("a");
  });

  it("ignores amount off by one micro", () => {
    const open = [intent("a", 5_000_000n, 0, 120)];
    expect(matchIntent(open, { amount: usd(5_000_001n), at: at(30) })).toBeNull();
    expect(matchIntent(open, { amount: usd(4_999_999n), at: at(30) })).toBeNull();
  });

  it("picks the oldest of two equal intents", () => {
    const open = [intent("newer", 5_000_000n, 10, 130), intent("older", 5_000_000n, 5, 125)];
    expect(matchIntent(open, { amount: usd(5_000_000n), at: at(20) })).toBe("older");
  });

  it("breaks a createdAt tie by id so the result is order independent", () => {
    const a = intent("a", 5_000_000n, 5, 125);
    const b = intent("b", 5_000_000n, 5, 125);
    const d = { amount: usd(5_000_000n), at: at(20) };
    expect(matchIntent([a, b], d)).toBe("a");
    expect(matchIntent([b, a], d)).toBe("a");
  });

  it("expired intent does not match", () => {
    expect(matchIntent([intent("a", 5_000_000n, 0, 120)], { amount: usd(5_000_000n), at: at(121) })).toBeNull();
  });

  it("an intent created after the deposit does not match", () => {
    expect(matchIntent([intent("a", 5_000_000n, 10, 130)], { amount: usd(5_000_000n), at: at(5) })).toBeNull();
  });

  it("skips an older intent whose window excludes the deposit", () => {
    const open = [intent("old", 5_000_000n, 0, 15), intent("new", 5_000_000n, 10, 130)];
    expect(matchIntent(open, { amount: usd(5_000_000n), at: at(20) })).toBe("new");
  });
});
