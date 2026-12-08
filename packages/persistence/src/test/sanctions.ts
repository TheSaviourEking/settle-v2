/** A sanctions list row as `SanctionsRepo.replaceList` takes it. */
export type SanctionsRow = { address: string; symbols: string[]; sdnUids: number[] };

/**
 * `n` distinct EVM rows (`0x` plus 40 lowercase hex digits, symbol ETH), numbered from `from`. The refresh refuses a
 * list below `risk_settings.sanctionsMinAddresses` (1,000), so a test that seeds a list it will refresh over uses at
 * least that many.
 */
export function sanctionsFixture(n = 1000, from = 1): SanctionsRow[] {
  return Array.from({ length: n }, (_, i) => ({ address: `0x${(from + i).toString(16).padStart(40, "0")}`, symbols: ["ETH"], sdnUids: [from + i] }));
}
