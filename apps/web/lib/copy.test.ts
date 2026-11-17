import { describe, expect, it } from "vitest";
import { PAYER_NOT_STATED, PAYER_SOMEONE, payerField, payerInSentence, walletNotice } from "./copy";

describe("a payer who gave no name", () => {
  it("is 'Someone' in a sentence and 'Not stated' in the receipt's From field", () => {
    expect(PAYER_SOMEONE).toBe("Someone");
    expect(PAYER_NOT_STATED).toBe("Not stated");
    for (const missing of [null, undefined, "", "   "]) {
      expect(payerInSentence(missing)).toBe("Someone");
      expect(payerField(missing)).toEqual({ name: "Not stated", stated: false });
    }
  });
  it("keeps a stated name, trimmed", () => {
    expect(payerInSentence("  Hans Becker ")).toBe("Hans Becker");
    expect(payerField(" Hans Becker")).toEqual({ name: "Hans Becker", stated: true });
  });
});

describe("walletNotice", () => {
  it("says calmly when the account cannot receive yet", () => {
    expect(walletNotice("pending")).toBe("Setting up your account");
    expect(walletNotice("needs_review")).toBe("We're finishing setting up your account. You can't receive payments just yet.");
    expect(walletNotice("ready")).toBeUndefined();
    expect(walletNotice(undefined)).toBeUndefined();
  });
});
