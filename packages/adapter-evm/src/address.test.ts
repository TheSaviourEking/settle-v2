import { parseEvmAddress, toChecksumAddress } from "@settle/domain";
import { getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { deriveEvmAddress } from "./address.js";

// The well-known address of private key 1.
const ONE = "0000000000000000000000000000000000000000000000000000000000000001";
const ONE_ADDRESS = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";

describe("deriveEvmAddress", () => {
  it("derives the lowercased address, with or without 0x", () => {
    expect(deriveEvmAddress(ONE)).toBe(ONE_ADDRESS);
    expect(deriveEvmAddress(`0x${ONE}`)).toBe(ONE_ADDRESS);
    expect(deriveEvmAddress(ONE.toUpperCase())).toBe(ONE_ADDRESS);
  });
  it("matches viem for random keys", () => {
    const pk = generatePrivateKey();
    expect(deriveEvmAddress(pk)).toBe(privateKeyToAccount(pk).address.toLowerCase());
  });
  it("throws on malformed keys without echoing them", () => {
    for (const bad of ["", "0x", "zz".repeat(32), "ab".repeat(31), "ab".repeat(33)]) {
      let msg = "";
      try {
        deriveEvmAddress(bad);
      } catch (e) {
        msg = e instanceof Error ? e.message : String(e);
      }
      expect(msg).toMatch(/private key/i);
      if (bad.length > 2) expect(msg).not.toContain(bad);
    }
  });
});

describe("domain's EIP-55 check agrees with viem", () => {
  // Imported at the top: loading viem inside the test body counted against the 5 s test timeout and took over 5 s on
  // busy CI runners.
  it("parseEvmAddress accepts exactly viem's checksum, and toChecksumAddress equals getAddress", () => {
    for (let n = 0; n < 200; n++) {
      const lower = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
      const checksummed = getAddress(lower);
      expect(toChecksumAddress(lower)).toBe(checksummed);
      expect(parseEvmAddress(checksummed)).toEqual({ ok: true, address: lower });
      // Flip the case of the first letter: viem rejects it, and so does the domain check.
      const i = [...checksummed].findIndex((c, k) => k > 1 && /[a-fA-F]/.test(c));
      if (i < 0) continue;
      const c = checksummed.charAt(i);
      const flipped = checksummed.slice(0, i) + (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()) + checksummed.slice(i + 1);
      const mixed = /[a-f]/.test(flipped.slice(2)) && /[A-F]/.test(flipped.slice(2));
      if (mixed) expect(parseEvmAddress(flipped)).toEqual({ ok: false });
    }
  });
});
