import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { namesMatch } from "./names.js";

const ada = { first: "Ada", middle: null, last: "Okafor" };
const adaC = { first: "Ada", middle: "Chioma", last: "Okafor" };

describe("namesMatch", () => {
  it("matches the same words in any order, with or without the middle name", () => {
    expect(namesMatch(adaC, "OKAFOR ADA CHIOMA")).toBe("match");
    expect(namesMatch(adaC, "Ada Okafor")).toBe("match");
    expect(namesMatch(adaC, "Chioma Ada Okafor")).toBe("match");
    expect(namesMatch(ada, "Okafor-Ada")).toBe("match");
    expect(namesMatch(ada, "okafor ada")).toBe("match");
  });
  it("ignores case, diacritics, extra whitespace and punctuation", () => {
    expect(namesMatch({ first: "Adé", middle: null, last: "Okafor" }, "ADE OKAFOR")).toBe("match");
    expect(namesMatch(ada, "ADÉ OKAFOR")).toBe("mismatch");
    expect(namesMatch({ first: "Ada", middle: null, last: "Okáfor" }, "  ada \t  OKAFOR \n")).toBe("match");
    expect(namesMatch({ first: "Ada", middle: null, last: "O'Brien" }, "ADA OBRIEN")).toBe("match");
    expect(namesMatch({ first: "Ada", middle: null, last: "O’Brien" }, "O'BRIEN, Ada")).toBe("match");
    expect(namesMatch({ first: "Ada", middle: null, last: "Okafor-Eze" }, "Ada Eze Okafor")).toBe("match");
    expect(namesMatch(ada, "Ada. Okafor")).toBe("match");
  });
  it("is a mismatch for a different or partly shared name", () => {
    expect(namesMatch(ada, "Adaeze Okafor")).toBe("mismatch");
    expect(namesMatch(ada, "Chidi Okafor")).toBe("mismatch");
    expect(namesMatch(ada, "Ada Eze")).toBe("mismatch");
    expect(namesMatch({ first: "Ada", middle: null, last: "Okafor-Eze" }, "Ada Okafor")).toBe("mismatch");
  });
  it("allows extra bank words: a title, a middle initial or an extra middle name", () => {
    expect(namesMatch(ada, "Mrs Ada Okafor")).toBe("match");
    expect(namesMatch(adaC, "Ada C Okafor")).toBe("match");
    expect(namesMatch(ada, "Ada Chioma Okafor")).toBe("match");
    expect(namesMatch(adaC, "Ada Chioma Chioma Okafor")).toBe("match");
  });
  it("is a mismatch when a first or last word is missing or only an initial", () => {
    expect(namesMatch(ada, "A Okafor")).toBe("mismatch");
    expect(namesMatch(ada, "Ada O")).toBe("mismatch");
    expect(namesMatch(ada, "Mrs Okafor")).toBe("mismatch");
  });
  it("keeps a word whole when it carries a combining mark outside U+0300-U+036F", () => {
    expect(namesMatch({ first: "Ada", middle: null, last: "Oka\u1ab0for" }, "Ada Okafor")).toBe("match");
    expect(namesMatch({ first: "Ada", middle: null, last: "Okafor" }, "Ada Oka\u20d0for")).toBe("match");
    expect(namesMatch({ first: "Ada", middle: null, last: "Oka\u1ab0for" }, "Ada Oka")).toBe("mismatch");
  });
  it("needs both first and last: empty and one-word names never match", () => {
    expect(namesMatch(ada, "OKAFOR")).toBe("mismatch");
    expect(namesMatch(ada, "")).toBe("mismatch");
    expect(namesMatch(ada, "  - ' ")).toBe("mismatch");
    expect(namesMatch({ first: "", middle: null, last: "Okafor" }, "Okafor")).toBe("mismatch");
    expect(namesMatch({ first: "", middle: null, last: "Okafor" }, "Okafor Okafor")).toBe("mismatch");
    expect(namesMatch({ first: "Ada", middle: null, last: " - " }, "Ada Ada")).toBe("mismatch");
    expect(namesMatch({ first: "", middle: null, last: "" }, "")).toBe("mismatch");
  });
  it("does not treat look-alike letters from another script as the same", () => {
    expect(namesMatch(ada, "Аda Okafor")).toBe("mismatch");
  });
  it("a repeated word must appear as often on the bank name", () => {
    expect(namesMatch({ first: "Ada", middle: null, last: "Ada" }, "Ada Okafor")).toBe("mismatch");
    expect(namesMatch({ first: "Ada", middle: null, last: "Ada" }, "Ada Ada")).toBe("match");
  });

  const word = fc.stringMatching(/^[a-z]{2,8}$/);
  it("property: a name always matches itself, shuffled, in any case", () => {
    fc.assert(
      fc.property(word, fc.option(word, { nil: null }), word, fc.boolean(), (first, middle, last, swap) => {
        const id = { first, middle, last };
        const parts = [first, ...(middle === null ? [] : [middle]), last];
        if (swap) parts.reverse();
        expect(namesMatch(id, parts.join("  ").toUpperCase())).toBe("match");
      }),
    );
  });
  it("property: extra bank words keep a match", () => {
    fc.assert(
      fc.property(word, word, fc.array(word, { maxLength: 4 }), fc.nat(5), (first, last, extra, at) => {
        const parts = [first, last];
        parts.splice(Math.min(at, parts.length), 0, ...extra);
        expect(namesMatch({ first, middle: null, last }, parts.join(" "))).toBe("match");
      }),
    );
  });
  it("property: dropping any first-name or last-name word never matches", () => {
    fc.assert(
      fc.property(word, word, word, word, (f1, f2, l1, l2) => {
        const id = { first: `${f1} ${f2}`, middle: null, last: `${l1}-${l2}` };
        const all = [f1, f2, l1, l2];
        fc.pre(new Set(all).size === 4);
        expect(namesMatch(id, all.join(" "))).toBe("match");
        for (let i = 0; i < all.length; i++) {
          expect(namesMatch(id, all.filter((_, j) => j !== i).join(" "))).toBe("mismatch");
        }
      }),
    );
  });
});
