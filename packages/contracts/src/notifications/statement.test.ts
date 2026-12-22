import { describe, expect, it } from "vitest";
import { renderNotification } from "./templates.js";

const ORIGINS = { app: "https://app.settle.test", site: "https://settle.test" };
/** The design's October. */
const OCTOBER: Record<string, string> = {
  month: "2026-10",
  opening: "1,423.50",
  paidIn: "2,940.00",
  paidCount: "9",
  people: "300.00",
  cashedOut: "2,500.00",
  returned: "",
  sent: "314.80",
  withdrawn: "",
  fees: "0.25",
  brought: "",
  adjustment: "",
  in: "3,240.00",
  out: "2,815.05",
  closing: "1,848.45",
};
const render = (data: Record<string, string>) => renderNotification("monthly_statement", data, ORIGINS);
const pre = (html: string): string => /<span style="display:none">([^<]*)<\/span>/.exec(html)?.[1] ?? "";

describe("monthly_statement", () => {
  it("has the subject, the preview line and one button to the month's page", () => {
    const r = render(OCTOBER);
    expect(r.subject).toBe("Your October statement");
    expect(pre(r.html)).toBe("$3,240.00 in, $2,815.05 out. Closing balance $1,848.45.");
    expect(r.text).toContain("Open statement: https://app.settle.test/statements/2026-10");
    expect(r.html.match(/class="btn"/g)).toHaveLength(1);
    expect(r.sms).toBe("");
  });

  it("lists the rows that moved, opening to closing, and says why it was sent", () => {
    const r = render(OCTOBER);
    expect(r.text).toContain(
      [
        "Opening balance, 1 Oct: $1,423.50",
        "Paid to you, 9 payments: +$2,940.00",
        "From people on Settle: +$300.00",
        "Cashed out: −$2,500.00",
        "Sent to people: −$314.80",
        "Network fees: −$0.25",
        "Closing balance, 31 Oct: $1,848.45",
      ].join("\n"),
    );
    expect(r.text).toContain("Cash-out fees come out of the naira you receive, so they aren't in this list.");
    expect(r.text).toContain("You get this on the 1st of each month. Turn statements off in Settings, Notifications: https://app.settle.test/settings/notifications");
    for (const absent of ["Withdrawn", "Adjustment", "returned", "brought over"]) expect(r.text).not.toContain(absent);
  });

  it("gives an adjustment, a withdrawal and money back their own rows", () => {
    const r = render({ ...OCTOBER, adjustment: "+10.00", withdrawn: "8.00", returned: "40.00", brought: "+1.00", paidIn: "1.00", paidCount: "1" });
    for (const row of ["Adjustment, made by Settle: +$10.00", "Withdrawn to saved addresses: −$8.00", "Cash-out returned: +$40.00", "Balance brought over: +$1.00", "Paid to you, 1 payment: +$1.00"]) {
      expect(r.text).toContain(row);
    }
    expect(render({ ...OCTOBER, adjustment: "−4.00" }).text).toContain("Adjustment, made by Settle: −$4.00");
  });

  it("knows the length of the month, and a balance below nothing", () => {
    const r = render({ ...OCTOBER, month: "2028-02", closing: "−5.00" });
    expect(r.subject).toBe("Your February statement");
    expect(r.text).toContain("Closing balance, 29 Feb: −$5.00");
    expect(r.text).toContain("−$5.00");
    expect(pre(r.html)).toContain("Closing balance −$5.00.");
    expect(render({ ...OCTOBER, month: "2026-12" }).text).toContain("Closing balance, 31 Dec");
  });

  it("with amounts hidden, no amount is anywhere in it", () => {
    const r = render({ month: "2026-10", hideAmounts: "true" });
    expect(r.subject).toBe("Your October statement");
    expect(pre(r.html)).toBe("See what came in and went out in October.");
    for (const part of [r.subject, pre(r.html), r.text]) expect(part).not.toMatch(/\$|\d+\.\d\d/);
    expect(r.text).toContain("Open statement: https://app.settle.test/statements/2026-10");
  });
});
