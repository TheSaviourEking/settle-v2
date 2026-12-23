import { describe, expect, it } from "vitest";
import { statementPage, type StatementView } from "./statement";

/** The design's October, in whole cents as the API's `shown`. */
const shown: StatementView["shown"] = {
  opening: "1423500000",
  paidIn: { count: 9, total: "2940000000" },
  receivedFromPeople: "300000000",
  cashedOut: "2500000000",
  cashOutReturned: "0",
  cashOutReturnedLater: "0",
  returnedLaterMonth: false,
  sent: "314800000",
  withdrawn: "0",
  networkFees: "250000",
  broughtOver: "0",
  adjustments: null,
  closing: "1848450000",
};
/** The ledger's exact figures are `shown`'s unless a test says otherwise. */
const page = (over: Partial<StatementView["shown"]> = {}, month = "2026-10", exact: Partial<StatementView["shown"]> = {}) =>
  statementPage({ ...shown, ...over, ...exact, month, shown: { ...shown, ...over } });
const lines = (over: Partial<StatementView["shown"]> = {}, month?: string) => page(over, month).rows.map((r) => [r.label, r.note ?? "", r.value].join("|"));

describe("statementPage", () => {
  it("is the design's rows and words", () => {
    expect(page()).toMatchObject({ title: "October 2026", closingLabel: "Closing balance, 31 October", closing: "$1,848.45" });
    expect(lines()).toEqual([
      "Opening balance|1 October|$1,423.50",
      "Paid to you|9 payments|+2,940.00",
      "From people on Settle||+300.00",
      "Cashed out||\u22122,500.00",
      "Sent to people||\u2212314.80",
      "Network fees||\u22120.25",
      "Closing balance|31 October|$1,848.45",
    ]);
    expect(page().rows.filter((r) => r.strong).map((r) => r.label)).toEqual(["Opening balance", "Closing balance"]);
  });

  it("an adjustment has its own row, even when it comes to nothing", () => {
    expect(lines({ adjustments: "10000000" })[6]).toBe("Adjustment|Made by Settle|+10.00");
    expect(lines({ adjustments: "-4000000" })[6]).toBe("Adjustment|Made by Settle|\u22124.00");
    expect(lines({ adjustments: "0" })[6]).toBe("Adjustment|Made by Settle|0.00");
  });

  it("shows a withdrawal, money back and a carried balance only when there are any", () => {
    const got = lines({ cashOutReturned: "40000000", withdrawn: "8000000", broughtOver: "1000000" });
    expect(got).toContain("Cash-out returned|From an earlier month|+40.00");
    expect(got).toContain("Withdrawn|To saved addresses|\u22128.00");
    expect(got).toContain("Balance brought over|Made by Settle|+1.00");
  });

  it("says which way money back went: from an earlier month, or from a later one", () => {
    expect(lines({ cashOutReturnedLater: "100000000", returnedLaterMonth: true })).toContain("Cash-out returned|From a later month|+100.00");
    const both = lines({ cashOutReturned: "40000000", cashOutReturnedLater: "100000000", returnedLaterMonth: true });
    expect(both.filter((l) => l.startsWith("Cash-out returned"))).toEqual(["Cash-out returned|From an earlier month|+40.00", "Cash-out returned|From a later month|+100.00"]);
  });

  it("says no month while the cash-out is not in the books, or was made in the same month", () => {
    expect(lines({ cashOutReturnedLater: "100000000" })).toContain("Cash-out returned||+100.00");
    expect(page({ cashOutReturnedLater: "100000000" }).rows.find((r) => r.label === "Cash-out returned")).not.toHaveProperty("note");
  });

  it("says a row may differ by a cent from Activity, only when rounding changed a row", () => {
    const plain = "Cash-out fees come out of the naira you receive, so they aren't in this list. Months run on Lagos time.";
    expect(page().about).toBe(plain);
    expect(page({}, "2026-10", { networkFees: "249000" }).about).toBe(`${plain} Rows are rounded to the cent so they add up, so one can differ by a cent from Activity.`);
    expect(page({}, "2026-10", { paidIn: { count: 9, total: "2939999999" } }).about).toContain("differ by a cent");
    // The balances are cut to the cent as the app shows them everywhere: that changes no row.
    expect(page({}, "2026-10", { closing: "1848450001", opening: "1423500001" }).about).toBe(plain);
  });

  it("an empty month keeps the designed rows at nothing, without a sign", () => {
    const zero = { opening: "0", paidIn: { count: 0, total: "0" }, receivedFromPeople: "0", cashedOut: "0", sent: "0", networkFees: "0", closing: "0" };
    expect(lines(zero)).toEqual([
      "Opening balance|1 October|$0.00",
      "Paid to you||0.00",
      "From people on Settle||0.00",
      "Cashed out||0.00",
      "Sent to people||0.00",
      "Network fees||0.00",
      "Closing balance|31 October|$0.00",
    ]);
  });

  it("knows each month's last day, one payment, and a balance below nothing", () => {
    expect(page({}, "2026-02").closingLabel).toBe("Closing balance, 28 February");
    expect(page({}, "2028-02").closingLabel).toBe("Closing balance, 29 February");
    expect(page({}, "2026-12").title).toBe("December 2026");
    expect(lines({ paidIn: { count: 1, total: "1000000" } })[1]).toBe("Paid to you|1 payment|+1.00");
    expect(page({ closing: "-5000000" }).closing).toBe("\u2212$5.00");
  });
});
