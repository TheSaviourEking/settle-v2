/**
 * EVM address checks (EIP-55), pure so `application` can validate a withdrawal address without an adapter.
 * Keccak-256 is implemented here (no dependency): it hashes 40 ASCII bytes once per address check, so a plain
 * BigInt implementation is fast enough. `adapter-evm` cross-checks it against viem.
 */

const MASK = (1n << 64n) - 1n;

const RC: readonly bigint[] = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

/** Rotation offsets r[x][y], indexed x + 5y. */
const ROT: readonly number[] = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];

const rotl = (v: bigint, n: number): bigint => (n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & MASK);
const lane = (a: bigint[], i: number): bigint => a[i] ?? 0n;

function keccakF(a: bigint[]): void {
  const c: bigint[] = new Array<bigint>(5).fill(0n);
  const b: bigint[] = new Array<bigint>(25).fill(0n);
  for (const rc of RC) {
    for (let x = 0; x < 5; x++) c[x] = lane(a, x) ^ lane(a, x + 5) ^ lane(a, x + 10) ^ lane(a, x + 15) ^ lane(a, x + 20);
    for (let x = 0; x < 5; x++) {
      const d = lane(c, (x + 4) % 5) ^ rotl(lane(c, (x + 1) % 5), 1);
      for (let y = 0; y < 25; y += 5) a[x + y] = lane(a, x + y) ^ d;
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(lane(a, x + 5 * y), ROT[x + 5 * y] ?? 0);
    }
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x++) a[x + y] = lane(b, x + y) ^ (~lane(b, ((x + 1) % 5) + y) & MASK & lane(b, ((x + 2) % 5) + y));
    }
    a[0] = lane(a, 0) ^ rc;
  }
}

const RATE = 136;

/** Keccak-256 as Ethereum uses it (the original Keccak padding, not SHA3-256's). */
export function keccak256(input: Uint8Array): Uint8Array {
  const padded = new Uint8Array(Math.floor(input.length / RATE + 1) * RATE);
  padded.set(input);
  padded[input.length] = (padded[input.length] ?? 0) ^ 0x01;
  padded[padded.length - 1] = (padded[padded.length - 1] ?? 0) ^ 0x80;
  const state: bigint[] = new Array<bigint>(25).fill(0n);
  for (let off = 0; off < padded.length; off += RATE) {
    for (let i = 0; i < RATE / 8; i++) {
      let v = 0n;
      for (let k = 7; k >= 0; k--) v = (v << 8n) | BigInt(padded[off + i * 8 + k] ?? 0);
      state[i] = lane(state, i) ^ v;
    }
    keccakF(state);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    let v = lane(state, i);
    for (let k = 0; k < 8; k++) {
      out[i * 8 + k] = Number(v & 0xffn);
      v >>= 8n;
    }
  }
  return out;
}

const LOWER = /^0x[0-9a-f]{40}$/;
const ANY_CASE = /^0x[0-9a-fA-F]{40}$/;

/** The EIP-55 mixed-case form of a lowercased `0x` address. */
export function toChecksumAddress(lower: string): string {
  if (!LOWER.test(lower)) throw new RangeError("toChecksumAddress: expects a lowercased 0x address");
  const digits = lower.slice(2);
  const hash = keccak256(new TextEncoder().encode(digits));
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
