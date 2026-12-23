import { describe, expect, it } from "vitest";
import { renderNotification } from "./templates.js";

const ORIGINS = { app: "https://app.settle.test", site: "https://settle.test" };
/** The design's October. */
const OCTOBER: Record<string, string> = {
  month: "2026-10",
  paidIn: "2,940.00",
  paidCount: "9",
  people: "300.00",
  cashedOut: "2,500.00",
  returned: "",
  sent: "314.80",
  withdrawn: "",
  fees: "0.25",
  adjustment: "",
  in: "3,240.00",
  out: "2,815.05",
};
const render = (data: Record<string, string>) => renderNotification("monthly_statement", data, ORIGINS);
const pre = (html: string): string => /<span style="display:none">([^<]*)<\/span>/.exec(html)?.[1] ?? "";

describe("monthly_statement", () => {
  it("has the subject, the preview line and one button to the month's page", () => {
    const r = render(OCTOBER);
    expect(r.subject).toBe("Your October statement");
    expect(pre(r.html)).toBe("$3,240.00 in, $2,815.05 out.");
    expect(r.text).toContain("Open statement: https://app.settle.test/statements/2026-10");
    expect(r.html.match(/class="btn"/g)).toHaveLength(1);
    expect(r.sms).toBe("");
  });

  it("lists the rows that moved, and says why it was sent", () => {
    const r = render(OCTOBER);
    expect(r.text).toContain(
      [
        "Paid to you, 9 payments: +$2,940.00",
        "From people on Settle: +$300.00",
        "Cashed out: −$2,500.00",
        "Sent to people: −$314.80",
        "Network fees: −$0.25",
      ].join("\n"),
    );
    expect(r.text).toContain("Cash-out fees come out of the naira you receive, so they aren't in this list.");
    expect(r.text).toContain("You get this on the 1st of each month. Turn statements off in Settings, Notifications: https://app.settle.test/settings/notifications");
    for (const absent of ["Withdrawn", "Adjustment", "returned", "brought over"]) expect(r.text).not.toContain(absent);
  });

  it("gives an adjustment, a withdrawal and money back their own rows", () => {
    const r = render({ ...OCTOBER, adjustment: "+10.00", withdrawn: "8.00", returned: "40.00", paidIn: "1.00", paidCount: "1" });
    for (const row of ["Adjustment, made by Settle: +$10.00", "Withdrawn to saved addresses: −$8.00", "Cash-out returned: +$40.00", "Paid to you, 1 payment: +$1.00"]) {
      expect(r.text).toContain(row);
    }
    expect(render({ ...OCTOBER, adjustment: "−4.00" }).text).toContain("Adjustment, made by Settle: −$4.00");
  });

  it("has no row for a balance brought over, even if one is handed to it", () => {
    expect(render({ ...OCTOBER, brought: "+1.00" }).text).not.toContain("brought over");
  });

  it("does not show a payment count of zero", () => {
    const text = render({ ...OCTOBER, paidCount: "0", paidIn: "0.02" }).text;
    expect(text).toContain("Paid to you: +$0.02");
    expect(text).not.toContain("0 payments");
  });

  it("never shows a balance, even if one is handed to it", () => {
    const r = render({ ...OCTOBER, opening: "1,423.50", closing: "1,848.45" });
    for (const part of [r.subject, pre(r.html), r.html, r.text]) {
      expect(part).not.toMatch(/balance,? (1|31|\$)|opening|closing/i);
      expect(part).not.toMatch(/1,423\.50|1,848/);
    }
    expect(r.text).toContain("October 2026");
  });

  it("with amounts hidden, no amount is anywhere in it", () => {
    const r = render({ month: "2026-10", hideAmounts: "true" });
    expect(r.subject).toBe("Your October statement");
    expect(pre(r.html)).toBe("See what came in and went out in October.");
    for (const part of [r.subject, pre(r.html), r.text]) expect(part).not.toMatch(/\$|\d+\.\d\d/);
    expect(r.text).toContain("Open statement: https://app.settle.test/statements/2026-10");
  });
});
