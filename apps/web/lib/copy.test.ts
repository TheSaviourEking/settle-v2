import { describe, expect, it } from "vitest";
import { PAYER_NOT_STATED, PAYER_SOMEONE, SEND, REQUESTS, WITHDRAW, CRYPTO, DOCUMENT_NAME, ID_NAMES, MONEY_OUT, VERIFY, joinIdNames, linkSupport, payerField, payerInSentence, walletNotice } from "./copy";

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

describe("send copy", () => {
  it("is the designed wording, with no crypto words", () => {
    expect(SEND.pickSmall).toBe("Arrives in seconds between Settle users. You see the small network cost before you send.");
    expect(SEND.networkNote).toBe("The network cost goes to the network that carries the money, not to Settle. It's set by the network and can change.");
    expect(SEND.onItsWay("Tunde")).toBe("On its way to Tunde.");
    expect(SEND.arrived("Tunde")).toBe("Tunde has it now.");
    expect(SEND.sameMark("Tunde")).toBe("Tunde's receipt carries the same mark.");
    expect(SEND.backNothingLost("Tunde")).toBe("Tunde wasn't sent anything, and the network cost came back too. Nothing is lost.");
    expect(SEND.backSmall).toBe("You can try again now. If it happens again, we'll look into it and message you.");
    // A send being checked is never promised back within minutes: it can wait for a person.
    expect(SEND.checkingSmall).toBe("We'll tell you as soon as we know. Your money is safe either way, and you don't need to do anything.");
    expect(SEND.checkingSmall).not.toMatch(/minute|back in your balance/);
    expect(WITHDRAW.checkingSmall).toBe(SEND.checkingSmall);
    expect(SEND.quoteExpired).toBe("The network cost may have changed. Nothing was sent, and your dollars are still in your balance. Check the amount and continue for a new one.");
    expect(SEND.failedBeforeSend).toBe("Something went wrong. Nothing was sent, and your dollars are still in your balance. Try again.");
    expect(SEND.confirmUnclear).toBe("Something went wrong before we heard back. Check your activity before you try again: your dollars are either on their way or still in your balance.");
    for (const v of Object.values(SEND)) {
      const text = typeof v === "function" ? v("Tunde") : v;
      expect(text).not.toMatch(/usdc|base|0x|wallet|gas|chain/i);
    }
  });
});

describe("requests and crypto copy", () => {
  it("requests: the designed small print", () => {
    expect(REQUESTS.small).toBe("Requests also show in your activity on Home. We'll tell you the moment one is paid.");
    expect(REQUESTS.notNow("Tunde", "$35.00")).toBe("You said not now to Tunde's $35.00 request. Nothing was paid.");
  });
  it("crypto words stay inside the crypto copy, and the rest of the copy has none", () => {
    expect(CRYPTO.lede).toBe(
      "Send dollars as USDC on Base to a wallet you own. Settle checks every address, and a new address can receive money 24 hours after you add it.",
    );
    expect(CRYPTO.disclosure).toBe("Sending to a crypto wallet?");
    // The network cost is set by the network and can change (Global Constraints).
    expect(CRYPTO.confirmNote).toBe(
      "Money sent to a wallet can't be pulled back, so check this address is yours. The network cost goes to the network that carries the money, not to Settle. It's set by the network and can change.",
    );
    expect(CRYPTO.quoteExpired).toBe("The network cost may have changed. Nothing was sent, and your dollars are still in your balance. Check the amount and review it again.");
    for (const v of [...Object.values(SEND), ...Object.values(REQUESTS), ...Object.values(WITHDRAW)]) {
      const text = typeof v === "string" ? v : v("Savings", "$1.00");
      expect(text).not.toMatch(/USDC|wallet|\bBase\b|0x/i);
    }
  });
});

describe("the country config", () => {
  it("names the IDs, one table for the market", () => {
    expect(ID_NAMES).toEqual({ nin: "NIN", bvn: "BVN" });
    expect(joinIdNames(["nin", "bvn"])).toBe("NIN and BVN");
    expect(joinIdNames(["bvn"])).toBe("BVN");
    expect(joinIdNames([])).toBe("");
    expect(DOCUMENT_NAME).toBe("ID document");
  });
  it("splits the support address out of a message so it can be a link", () => {
    expect(linkSupport("If it's yours, email support@settleme.cash.")).toEqual(["If it's yours, email ", { email: "support@settleme.cash" }, "."]);
    expect(linkSupport("No address here.")).toEqual(["No address here."]);
  });
});

describe("promises a phone-only account can rely on", () => {
  it("says message where a text or a person follows, and shows the result in Settle where only email goes out", () => {
    expect(MONEY_OUT.frozenBody).toBe("Your balance is safe. We'll message you. Getting paid works as normal.");
    expect(VERIFY.reviewLede).toBe("The result will show in Settle within a day. Your balance and limits are unchanged, and getting paid works as normal.");
    expect(VERIFY.tier3SentLede).toMatch(/always within a day\. The result will show in Settle\.$/);
  });
});
