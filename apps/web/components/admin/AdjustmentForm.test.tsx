// @vitest-environment jsdom
import { act, useState } from "react";
import { describe, expect, it } from "vitest";
import { templatesFor } from "../../lib/admin/recon";
import { AdjustmentForm, initialAdjustment, type AdjustmentValue } from "./AdjustmentForm";
import { mount, must } from "./dom";

const HOLDER = "holder:fake:acct_1:USDC";

function Host({ kind, caseAmount = "30000000", noConfig = false }: { kind: string; caseAmount?: string; noConfig?: boolean }) {
  const ownerAboveUsd = noConfig ? undefined : "100";
  const templates = templatesFor(kind);
  const [v, setV] = useState<AdjustmentValue>(initialAdjustment(templates, caseAmount));
  return <AdjustmentForm templates={templates} subject={{ username: "ada", holderKey: HOLDER }} caseAmount={caseAmount} ownerAboveUsd={ownerAboveUsd} maxUsd="1000" value={v} onChange={setV} />;
}

/** Types into a controlled input the way React sees it. */
async function type(el: HTMLInputElement, text: string): Promise<void> {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    set?.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const rows = (c: HTMLElement) => [...c.querySelectorAll("table.journal tbody tr")].map((r) => [...r.querySelectorAll("td")].map((td) => td.textContent));

describe("<AdjustmentForm>", () => {
  it("offers only the case kind's templates, with the case amount filled in and every leg shown", async () => {
    const m = await mount(<Host kind="wallet_shortfall" />);
    const options = [...m.container.querySelectorAll("option")].map((o) => o.value);
    expect(options).toEqual(["debit_user", "holder_loss"]);
    expect(must(m.container.querySelector<HTMLInputElement>("input[aria-label='Amount']")).value).toBe("30.00");
    expect(rows(m.container)).toEqual([
      ["user:@ada:available", "$30.00", ""],
      [HOLDER, "", "$30.00"],
    ]);
    expect(m.container.textContent).toContain("A different admin approves it. Nothing posts until then, and the user is not told.");
    expect(m.container.textContent).not.toContain("Needs an Owner to approve.");

    // Another template: the legs follow it.
    const select = must(m.container.querySelector("select"));
    await act(async () => {
      select.value = "holder_loss";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(rows(m.container).map((r) => r[0])).toEqual(["settle:losses", HOLDER]);
    await m.unmount();
  });

  it("says an Owner approves at or above the threshold, and asks for CONFIRM above the case amount", async () => {
    const m = await mount(<Host kind="wallet_surplus" caseAmount="150000000" />);
    expect(m.container.textContent).toContain("Needs an Owner to approve.");
    const amount = must(m.container.querySelector<HTMLInputElement>("input[aria-label='Amount']"));
    await type(amount, "99.99");
    expect(m.container.textContent).not.toContain("Needs an Owner to approve.");
    expect(m.container.querySelector("input[aria-label='Type CONFIRM']")).toBeNull();

    await type(amount, "151");
    expect(m.container.textContent).toContain("That is more than this case's $150.00. Type CONFIRM to propose it anyway.");
    await type(must(m.container.querySelector<HTMLInputElement>("input[aria-label='Type CONFIRM']")), "CONFIRM");
    expect(m.container.textContent).not.toContain("Type CONFIRM to propose it anyway.");
    expect(rows(m.container)[0]).toEqual([HOLDER, "$151.00", ""]);

    await type(amount, "1000.01");
    expect(m.container.textContent).toContain("The largest adjustment is $1,000.00.");
    expect(m.container.querySelector("table.journal")).toBeNull();
    await type(amount, "");
    expect(m.container.textContent).toContain("Enter an amount to see the entry.");
    await m.unmount();
  });

  it("caps Hold the surplus at the case amount: no CONFIRM lifts it", async () => {
    const m = await mount(<Host kind="wallet_surplus" caseAmount="10000000" />);
    const select = must(m.container.querySelector("select"));
    await act(async () => {
      select.value = "holder_surplus";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await type(must(m.container.querySelector<HTMLInputElement>("input[aria-label='Amount']")), "11");
    expect(m.container.textContent).toContain("Hold or write off at most this case's $10.00.");
    expect(m.container.querySelector("input[aria-label='Type CONFIRM']")).toBeNull();
    await m.unmount();
  });

  it("says the approver is unknown when the settings did not load", async () => {
    const m = await mount(<Host kind="wallet_shortfall" noConfig />);
    expect(m.container.textContent).toContain("Approver unknown: the settings didn't load. Nothing posts until an admin approves it, and the user is not told.");
    expect(m.container.textContent).not.toContain("A different admin approves it.");
    await m.unmount();
  });

  it("announces the over-case words and the CONFIRM field, and marks the amount invalid while they apply", async () => {
    const m = await mount(<Host kind="wallet_surplus" caseAmount="10000000" />);
    const amount = must(m.container.querySelector<HTMLInputElement>("input[aria-label='Amount']"));
    expect(amount.getAttribute("aria-invalid")).toBe("false");
    await type(amount, "11");
    const live = must(m.container.querySelector("[aria-live='polite']"));
    const err = must(live.querySelector(".hint-err"));
    expect(err.textContent).toBe("That is more than this case's $10.00. Type CONFIRM to propose it anyway.");
    expect(live.querySelector("input[aria-label='Type CONFIRM']")).not.toBeNull();
    expect(amount.getAttribute("aria-invalid")).toBe("true");
    expect(amount.getAttribute("aria-describedby")).toBe(err.id);
    await type(amount, "2000");
    expect(amount.getAttribute("aria-invalid")).toBe("true");
    expect(must(live.querySelector(".hint-err")).textContent).toBe("The largest adjustment is $1,000.00.");
    await m.unmount();
  });

  it("has nothing to offer a kind no template fits", async () => {
    const m = await mount(<Host kind="stuck_payout" />);
    expect(m.container.querySelector("select")).toBeNull();
    await m.unmount();
  });
});
