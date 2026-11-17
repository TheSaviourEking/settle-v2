/** Crockford base32: no I, L, O or U. */
export const SERIAL_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const SERIAL = /^STL-[0-9A-HJKMNP-TV-Z]{4}-[0-9]{4}$/;

/** The only randomness a serial needs; structurally a subset of the ports' RandomSource. */
export interface SerialRandom {
  bytes(n: number): Uint8Array;
}

/**
 * A uniform index in [0, n) from random bytes by rejection sampling: bytes at or above the largest
 * multiple of n below 256 are discarded, so no value is favoured. (For n = 32 nothing is discarded.)
 */
function uniformIndex(random: SerialRandom, n: number): number {
  const limit = 256 - (256 % n);
  for (;;) {
    const [b] = random.bytes(1);
    if (b === undefined) throw new Error("RandomSource returned no bytes");
    if (b < limit) return b % n;
  }
}

/** `STL-` + 4 Crockford characters + `-` + 4 digits, e.g. `STL-4Q7K-2291`. Not unique by itself: store it under a UNIQUE constraint. */
export function newSerial(random: SerialRandom): string {
  let letters = "";
  for (let i = 0; i < 4; i++) letters += SERIAL_ALPHABET[uniformIndex(random, SERIAL_ALPHABET.length)];
  let digits = "";
  for (let i = 0; i < 4; i++) digits += String(uniformIndex(random, 10));
  return `STL-${letters}-${digits}`;
}

export const isSerial = (s: string): boolean => SERIAL.test(s);
