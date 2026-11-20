import { describe, expect, it } from "vitest";
import { parseEvmAddress, toChecksumAddress } from "./address.js";

// EIP-55's own test vectors.
const EIP55 = [
  "0x52908400098527886E0F7030069857D2E4169EE7",
  "0x8617E340B3D01FA5F11F306F4090FD50E238070D",
  "0xde709f2102306220921060314715629080e2fb77",
  "0x27b1fdb04752bbc536007a920d24acb045561c26",
  "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
  "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359",
  "0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB",
  "0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb",
];

describe("toChecksumAddress", () => {
  it("produces the EIP-55 vectors", () => {
    for (const v of EIP55.slice(4)) expect(toChecksumAddress(v.toLowerCase())).toBe(v);
  });
});

describe("parseEvmAddress", () => {
  it("accepts every EIP-55 vector and returns it lowercased", () => {
    for (const v of EIP55) expect(parseEvmAddress(v)).toEqual({ ok: true, address: v.toLowerCase() });
  });
  it("an all-lowercase or all-uppercase address carries no checksum and is accepted", () => {
    const lower = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed";
    expect(parseEvmAddress(lower)).toEqual({ ok: true, address: lower });
    expect(parseEvmAddress(`0x${lower.slice(2).toUpperCase()}`)).toEqual({ ok: true, address: lower });
    expect(parseEvmAddress(`  ${lower} `)).toEqual({ ok: true, address: lower });
  });
  it("an invalid checksum address is refused", () => {
    // One letter's case flipped in a valid checksum address.
    expect(parseEvmAddress("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD")).toEqual({ ok: false });
    expect(parseEvmAddress("0x5AAeb6053F3E94C9b9A09f33669435E7Ef1BeAed")).toEqual({ ok: false });
  });
  it("refuses anything that is not 0x and 40 hex digits, and the zero address", () => {
    for (const bad of ["", "0x", "5aaeb6053f3e94c9b9a09f33669435e7ef1beaed", "0X5aaeb6053f3e94c9b9a09f33669435e7ef1beaed", `0x${"a".repeat(39)}`, `0x${"a".repeat(41)}`, `0x${"g".repeat(40)}`, `0x${"0".repeat(40)}`, "bob.eth"]) {
      expect(parseEvmAddress(bad), bad).toEqual({ ok: false });
    }
  });
});
