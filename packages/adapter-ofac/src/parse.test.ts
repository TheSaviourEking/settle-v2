import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractDigitalCurrencyAddresses } from "./parse.js";

const FIXTURE = readFileSync(new URL("./fixtures/sdn-sample.xml", import.meta.url), "utf8");

async function* chunked(text: string, sizes: () => number): AsyncIterable<string> {
  for (let i = 0; i < text.length; ) {
    const n = Math.max(1, sizes());
    yield text.slice(i, i + n);
    i += n;
  }
}
const whole = (text: string) => extractDigitalCurrencyAddresses(chunked(text, () => text.length));
/** A seeded generator (mulberry32), so a failure replays. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const EXPECTED = [
  { sdnUid: 45314, symbol: "XBT", address: "bc1qardcxz845jw83vgfvcmewhuxa0ag9gchjwmcfd" },
  { sdnUid: 45314, symbol: "ETH", address: "0x983a81ca6FB1e441266D2FbcB7D8E530AC2E05A2" },
  { sdnUid: 45314, symbol: "USDT", address: "0x983a81ca6FB1e441266D2FbcB7D8E530AC2E05A2" },
  { sdnUid: 45314, symbol: "USDC", address: "0x983a81ca6FB1e441266D2FbcB7D8E530AC2E05A2" },
  { sdnUid: 43085, symbol: "USDT", address: "0x38735f03b30FbC022DdD06ABED01F0Ca823C6a94" },
  { sdnUid: 58287, symbol: "TRX", address: "TXN3hVukebhyYR31YPCYd7aJAvmUeXu1ab" },
  { sdnUid: 58287, symbol: "SOL", address: "6wjqWWra8ombzaw6VHrG5xpQ972jCYF6bbHiFCbWmr4U" },
  { sdnUid: 58287, symbol: "XBT", address: "bc1qjzk63wwatq2f638psymq3qapn00aqgksyx56l3t8eg7zuuccwasq498khf" },
  { sdnUid: 58287, symbol: "XBT", address: "bc1qz654h5qcqzalv6ltpxsk4ksdcc3e20wkedqntgnarv3a0t2e2p7scr48pl" },
  { sdnUid: 58287, symbol: "ETH", address: "0xe05f529f5284d75624eba386cb716928c3b54a2a" },
  { sdnUid: 58287, symbol: "ETH", address: "0x6b69e2a7545c166417a80c61a77562052bffa9c5" },
  { sdnUid: 990001, symbol: "ETH", address: "ABCDEF0123456789ABCDEF0123456789ABCDEF01" },
  { sdnUid: 990001, symbol: "TRX", address: "TPrefixTronAddressFixture111111111" },
  { sdnUid: 990001, symbol: "SOL", address: "PrefixSo1anaAddressFixture1111111111111111" },
  { sdnUid: 990001, symbol: "USDT", address: "0x00000000000000000000000000000000000Fe7c4" },
  { sdnUid: 990002, symbol: "ŁTC", address: "bc1qmultibytefixture0000000000000000000000" },
];

describe("extractDigitalCurrencyAddresses", () => {
  it("parses Digital Currency Address ids whatever the namespace prefix", async () => {
    const r = await whole(FIXTURE);
    expect(r.complete).toBe(true);
    expect(r.entries).toEqual(EXPECTED);
    // ETH, TRX, SOL and USDT ids appear both without a prefix and under `sdn:`.
    for (const symbol of ["ETH", "TRX", "SOL", "USDT"]) {
      expect(r.entries.filter((e) => e.symbol === symbol && e.sdnUid !== 990001).length).toBeGreaterThan(0);
      expect(r.entries.filter((e) => e.symbol === symbol && e.sdnUid === 990001)).toHaveLength(1);
    }
  });

  it("skips ids that are not digital currency addresses", async () => {
    const r = await whole(FIXTURE);
    const all = JSON.stringify(r);
    for (const other of ["X0000001", "LT8338945", "755260288", "www.valerianlabs.com", "Male", "400430477"]) expect(all).not.toContain(other);
    expect(FIXTURE).toContain("<idType>Passport</idType>");
  });

  it("reads the publish date", async () => {
    expect((await whole(FIXTURE)).publishDate).toBe("12/07/2026");
    const none = await whole('<sdnList xmlns="urn:x"><sdnEntry><uid>1</uid></sdnEntry></sdnList>');
    expect(none).toEqual({ entries: [], publishDate: null, complete: true, unrecognisedIds: 0 });
  });

  it("the fixture parsed one character per chunk gives the same entries as one chunk", async () => {
    const one = await whole(FIXTURE);
    expect(await extractDigitalCurrencyAddresses(chunked(FIXTURE, () => 1))).toEqual(one);
    for (const seed of [1, 2, 3, 42, 2026]) {
      const rnd = seeded(seed);
      const r = await extractDigitalCurrencyAddresses(chunked(FIXTURE, () => 1 + Math.floor(rnd() * 64)));
      expect(r, `seed ${seed}`).toEqual(one);
    }
  });

  it("a tag, an attribute or an idNumber split across chunks parses the same", async () => {
    const one = await whole(FIXTURE);
    for (const marker of ["<sdn:idNumber>", "xmlns:sdn=", "0x983a81ca6FB1e441", "</sdnList>", "<publshInformation>", "&amp;", "Digital Currency Address - SO"]) {
      const at = FIXTURE.indexOf(marker);
      expect(at, marker).toBeGreaterThan(0);
      for (let cut = at; cut <= at + marker.length; cut++) {
        const parts = [FIXTURE.slice(0, cut), FIXTURE.slice(cut)];
        const r = await extractDigitalCurrencyAddresses((async function* () { yield* parts; })());
        expect(r, `${marker} cut at ${cut - at}`).toEqual(one);
      }
    }
  });

  it("matches elements by local name with any prefix, and decodes entities and CDATA", async () => {
    const xml = `<?xml version="1.0"?>
<!-- a comment with <sdnEntry> inside and a > -->
<x:sdnList xmlns:x="urn:a" attr="a > b"><x:publshInformation><x:Publish_Date>01/02/2026</x:Publish_Date></x:publshInformation>
<y:sdnEntry xmlns:y="urn:a"><y:uid> 7 </y:uid><y:idList><y:id><y:uid>70</y:uid>
<y:idType>Digital Currency Address - XBT </y:idType><y:idNumber><![CDATA[bc1q&amp;]]></y:idNumber></y:id>
<y:id><y:idType>Digital Currency Address - ETH</y:idType><y:idNumber>0x&#x41;&#66;</y:idNumber><y:empty/></y:id>
<y:id><y:idType>Digital Currency Address - TRX</y:idType><y:idNumber>T&amp;1&lt;2</y:idNumber></y:id></y:idList></y:sdnEntry></x:sdnList>`;
    const expected = {
      entries: [
        { sdnUid: 7, symbol: "XBT", address: "bc1q&amp;" },
        { sdnUid: 7, symbol: "ETH", address: "0xAB" },
        { sdnUid: 7, symbol: "TRX", address: "T&1<2" },
      ],
      publishDate: "01/02/2026",
      complete: true,
      unrecognisedIds: 0,
    };
    expect(await whole(xml)).toEqual(expected);
    // The same whatever the chunks, an entity split across two included.
    expect(await extractDigitalCurrencyAddresses(chunked(xml, () => 1))).toEqual(expected);
    for (const seed of [1, 2, 3, 42, 2026]) {
      const rnd = seeded(seed);
      expect(await extractDigitalCurrencyAddresses(chunked(xml, () => 1 + Math.floor(rnd() * 16))), `seed ${seed}`).toEqual(expected);
    }
  });

  it("stores and counts ids that name a digital currency but not in the exact form", async () => {
    const xml = `<sdnList><sdnEntry><uid>9</uid><idList>
<id><idType>Digital Currency Address - ETH</idType><idNumber>0x1</idNumber></id>
<id><idType>Digital Currency Address-ETH</idType><idNumber>0x2</idNumber></id>
<id><idType>digital currency address - XBT</idType><idNumber>bc1q</idNumber></id>
<id><idType>Digital Currency Wallet - TRX</idType><idNumber>Tabc</idNumber></id>
<id><idType>Passport</idType><idNumber>X1</idNumber></id>
<id><idType>Digital Currency Address - </idType><idNumber>abc</idNumber></id>
<id><idType>Digital Currency</idType><idNumber>Dnodash</idNumber></id>
<id><idType>Digital Currency Address - xmr </idType><idNumber>   </idNumber></id>
</idList></sdnEntry></sdnList>`;
    const r = await whole(xml);
    // Every digital currency id with an address is stored: the symbol is what follows the last "-", upper-cased, or
    // UNKNOWN. Only one with no address is left out.
    expect(r.entries).toEqual([
      { sdnUid: 9, symbol: "ETH", address: "0x1" },
      { sdnUid: 9, symbol: "ETH", address: "0x2" },
      { sdnUid: 9, symbol: "XBT", address: "bc1q" },
      { sdnUid: 9, symbol: "TRX", address: "Tabc" },
      { sdnUid: 9, symbol: "UNKNOWN", address: "abc" },
      { sdnUid: 9, symbol: "UNKNOWN", address: "Dnodash" },
    ]);
    // The three misspelt forms, the one with no symbol (its type trims to "Digital Currency Address -") and the bare one.
    expect(r.unrecognisedIds).toBe(5);
    expect((await whole(FIXTURE)).unrecognisedIds).toBe(0);
  });

  it("an id with an empty address, an empty symbol or nested uids gives no wrong entry", async () => {
    const xml = `<sdnList><sdnEntry><uid>9</uid><akaList><aka><uid>12</uid></aka></akaList><idList>
<id><uid>91</uid><idType>Digital Currency Address - </idType><idNumber>abc</idNumber></id>
<id><uid>92</uid><idType>Digital Currency Address - ETH</idType><idNumber>   </idNumber></id>
<id><uid>93</uid><idType>Digital Currency Address - TRX</idType><idNumber>Tabc</idNumber></id>
</idList></sdnEntry></sdnList>`;
    expect((await whole(xml)).entries).toEqual([
      { sdnUid: 9, symbol: "UNKNOWN", address: "abc" },
      { sdnUid: 9, symbol: "TRX", address: "Tabc" },
    ]);
  });

  it("a body cut off before the closing root tag is not complete", async () => {
    const cut = FIXTURE.slice(0, FIXTURE.indexOf("</sdnList>"));
    expect((await whole(cut)).complete).toBe(false);
    const midElement = FIXTURE.slice(0, FIXTURE.indexOf("<idNumber>0x983a") + 14);
    expect((await whole(midElement)).complete).toBe(false);
    expect((await whole("")).complete).toBe(false);
  });

  it("an entry whose uid is not a whole number fails the parse", async () => {
    await expect(whole("<sdnList><sdnEntry><uid>x1</uid><idList><id><idType>Digital Currency Address - ETH</idType><idNumber>0x1</idNumber></id></idList></sdnEntry></sdnList>")).rejects.toThrow(/uid/);
  });
});
