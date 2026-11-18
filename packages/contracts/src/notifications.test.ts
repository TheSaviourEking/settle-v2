import { describe, expect, it } from "vitest";
import { renderNotification } from "./notifications.js";

describe("renderNotification", () => {
  it("sign_in_code spaces the code after the third digit", () => {
    const r = renderNotification("sign_in_code", { code: "482913" });
    expect(r.subject).toBe("Your Settle code is 482 913");
    expect(r.text).toContain("It expires in 10 minutes. If you didn't ask for it, you can ignore this email.");
    expect(r.html).toContain("482 913");
    expect(r.sms).toBe("Your Settle code is 482913. It expires in 10 minutes.");
  });
  it("payment_received names the payer and the receipt", () => {
    const r = renderNotification("payment_received", { payer: "Ada", amount: "$12.00", serial: "S-001" });
    expect(r.subject).toBe("Ada paid you $12.00");
    expect(r.text).toContain("It's in your balance now. Receipt S-001.");
  });
  it("payment_received without a payer name says Someone, and omits a missing receipt", () => {
    const r = renderNotification("payment_received", { amount: "$12.00" });
    expect(r.subject).toBe("Someone paid you $12.00");
    expect(r.text).not.toContain("Receipt");
  });
  it("escapes html in names", () => {
    const r = renderNotification("payment_received", { payer: "<b>x</b>", amount: "$1.00" });
    expect(r.html).not.toContain("<b>x</b>");
    expect(r.html).toContain("&lt;b&gt;x&lt;/b&gt; paid you $1.00");
  });
});
