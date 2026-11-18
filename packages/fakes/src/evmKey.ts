import { randomBytes } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";

// The fakes cannot import @settle/adapter-evm (its tests import @settle/fakes: a package cycle), so
// this mirrors deriveEvmAddress. fakes.test.ts pins both to the same known vector.

const KEY_HEX = /^(?:0x)?([0-9a-fA-F]{64})$/;

/** The lowercased address of a 64-hex secp256k1 key (with or without 0x), or undefined if malformed. */
export function fakeDeriveEvmAddress(privateKeyHex: string): string | undefined {
  const hex = KEY_HEX.exec(privateKeyHex)?.[1];
  if (!hex) return undefined;
  try {
    return privateKeyToAccount(`0x${hex.toLowerCase()}`).address.toLowerCase();
  } catch {
    return undefined;
  }
}

/** A random secp256k1 private key as 64 lowercase hex digits (no 0x), with its lowercased address. */
export function fakeEvmKey(): { key: string; address: string } {
  for (;;) {
    const key = randomBytes(32).toString("hex");
    const address = fakeDeriveEvmAddress(key);
    if (address) return { key, address }; // skips the (astronomically rare) out-of-range values
  }
}
