import { keccak_256 } from "@noble/hashes/sha3";

/**
 * EVM address checks (EIP-55), pure so `application` can validate a withdrawal address without an adapter.
 * Keccak-256 is `@noble/hashes` (audited, already in the tree via viem). `adapter-evm` cross-checks this against viem.
 */

const LOWER = /^0x[0-9a-f]{40}$/;
const ANY_CASE = /^0x[0-9a-fA-F]{40}$/;

/** The EIP-55 mixed-case form of a lowercased `0x` address. */
export function toChecksumAddress(lower: string): string {
  if (!LOWER.test(lower)) throw new RangeError("toChecksumAddress: expects a lowercased 0x address");
  const digits = lower.slice(2);
  const hash = keccak_256(new TextEncoder().encode(digits));
  let out = "0x";
  for (let i = 0; i < 40; i++) {
    const ch = digits.charAt(i);
    const nibble = ((hash[i >> 1] ?? 0) >> (i % 2 === 0 ? 4 : 0)) & 0x0f;
    out += nibble >= 8 ? ch.toUpperCase() : ch;
  }
  return out;
}

/**
 * A withdrawal destination as typed: `0x` and 40 hex digits. An all-lowercase or all-uppercase address carries
 * no checksum and is accepted; a mixed-case one must be a valid EIP-55 checksum (a typo in it is caught). The
 * zero address is refused. The result is lowercased: addresses are stored and compared that way.
 */
export function parseEvmAddress(raw: string): { ok: true; address: string } | { ok: false } {
  const s = raw.trim();
  if (!ANY_CASE.test(s)) return { ok: false };
  const digits = s.slice(2);
  const lower = `0x${digits.toLowerCase()}`;
  if (lower === `0x${"0".repeat(40)}`) return { ok: false };
  const mixed = digits !== digits.toLowerCase() && digits !== digits.toUpperCase();
  if (mixed && toChecksumAddress(lower) !== s) return { ok: false };
  return { ok: true, address: lower };
}
