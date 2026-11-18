import { privateKeyToAccount } from "viem/accounts";

const KEY_HEX = /^(?:0x)?([0-9a-fA-F]{64})$/;

/**
 * The lowercased EVM address a secp256k1 private key controls. Accepts 64 hex digits with or
 * without `0x`. Errors never include the key.
 */
export function deriveEvmAddress(privateKeyHex: string): string {
  const hex = KEY_HEX.exec(privateKeyHex)?.[1];
  if (!hex) throw new Error("deriveEvmAddress: not a 32-byte hex private key");
  try {
    return privateKeyToAccount(`0x${hex.toLowerCase()}`).address.toLowerCase();
  } catch {
    // Out of range for secp256k1 (zero or >= n). viem's own message may echo the key.
    throw new Error("deriveEvmAddress: private key is out of range");
  }
}
