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
  it("is a mismatch when the bank name has an initial, a title or any word the ID does not", () => {
    expect(namesMatch(ada, "A Okafor")).toBe("mismatch");
    expect(namesMatch(adaC, "Ada C Okafor")).toBe("mismatch");
    expect(namesMatch(ada, "Mrs Ada Okafor")).toBe("mismatch");
    expect(namesMatch(ada, "Ada Chioma Okafor")).toBe("mismatch");
    expect(namesMatch(adaC, "Ada Chioma Chioma Okafor")).toBe("mismatch");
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
  it("property: dropping the first or last word never matches", () => {
    fc.assert(
      fc.property(word, word, word, (first, last, other) => {
        fc.pre(other !== first && other !== last && first !== last);
        const id = { first, middle: null, last };
        expect(namesMatch(id, `${first} ${other}`)).toBe("mismatch");
        expect(namesMatch(id, `${other} ${last}`)).toBe("mismatch");
        expect(namesMatch(id, first)).toBe("mismatch");
      }),
    );
  });
});
