import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { REQUIRED_CONFIRMATIONS } from "./confirmations.js";
import { isSerial, newSerial, SERIAL_ALPHABET } from "./serial.js";

const cryptoRandom = {
  bytes: (n: number) => new Uint8Array(randomBytes(n)),
  digits: () => {
    throw new Error("newSerial must not depend on digits()");
  },
};

/** Replays fixed bytes, then fails loudly if more are requested. */
const scripted = (bytes: number[]) => {
  let i = 0;
  return {
    bytes: (n: number) => {
      const out = bytes.slice(i, i + n);
      if (out.length < n) throw new Error("scripted random exhausted");
      i += n;
      return Uint8Array.from(out);
    },
    digits: () => "",
  };
};

describe("serial", () => {
  it("serial matches STL-XXXX-NNNN using Crockford alphabet", () => {
    expect(SERIAL_ALPHABET).toBe("0123456789ABCDEFGHJKMNPQRSTVWXYZ");
    const re = /^STL-[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[0-9]{4}$/;
    const seen = new Set<string>();
    for (let k = 0; k < 1000; k++) {
      const s = newSerial(cryptoRandom);
      expect(s).toMatch(re);
      expect(isSerial(s)).toBe(true);
      seen.add(s);
    }
    expect(seen.size).toBeGreaterThan(990);
  });

  it("maps bytes to characters without modulo bias (rejects bytes >= 250 for digits)", () => {
    // Letters: 32 divides 256, so byte & 31 is uniform. Digits: 250..255 are rejected.
    const s = newSerial(scripted([0, 31, 63, 255, 250, 9, 249, 10, 0]));
    expect(s).toBe("STL-0ZZZ-9900");
  });

  it("isSerial rejects other shapes and excluded letters", () => {
    for (const bad of ["", "STL-4Q7K-229", "STL-4Q7K-22911", "stl-4q7k-2291", "STL-4Q7I-2291", "STL-4Q7L-2291",
      "STL-4Q7O-2291", "STL-4Q7U-2291", "XTL-4Q7K-2291", " STL-4Q7K-2291", "STL-4Q7K-2291\n", "STL-4Q7K-22A1"]) {
      expect(isSerial(bad), bad).toBe(false);
    }
    expect(isSerial("STL-4Q7K-2291")).toBe(true);
  });
});

describe("REQUIRED_CONFIRMATIONS", () => {
  it("is fixed per chain", () => {
    expect(REQUIRED_CONFIRMATIONS).toEqual({ base: 12, ethereum: 12, bsc: 15, solana: 32 });
  });
});
