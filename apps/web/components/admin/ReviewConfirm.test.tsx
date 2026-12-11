// @vitest-environment jsdom
import { act } from "react";
import { describe, expect, it } from "vitest";
import { ApiError } from "../../lib/api";
import { AdminContext, type AdminSession } from "./AdminContext";
import { mount, must } from "./dom";
import { ReviewConfirm, type ReviewConfirmProps } from "./ReviewConfirm";

const session = (sudoUntil = "2999-01-01T00:00:00.000Z"): AdminSession => ({
  me: { id: "a1", name: "Ifeoma Nwosu", email: "i@x.test", role: "operations", permissions: [], sudoUntil },
  setSudoUntil: () => {},
  toast: () => {},
});

const base: ReviewConfirmProps = {
  title: "Review change",
  lead: "Cash-out fee. Check both columns, then type CONFIRM.",
  before: { label: "Now, v4", value: "0.80%", sub: "Since 1 Oct, 00:00" },
  after: { label: "After, v5", value: "0.90%", sub: "From 18:00 WAT today" },
  reason: "Payout cost review PC-09",
  impact: ["Applies to quotes created after 18:00 WAT today."],
  confirmLabel: "Type CONFIRM to schedule this change",
  button: "Schedule change",
  onConfirm: async () => {},
  onBack: () => {},
};

async function type(input: HTMLInputElement, text: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const buttonNamed = (root: HTMLElement, name: string) => must([...root.querySelectorAll("button")].find((b) => b.textContent === name), name);

describe("<ReviewConfirm>", () => {
  it("shows the old and new values side by side, when, who and why", async () => {
    const m = await mount(
      <AdminContext.Provider value={session()}>
        <ReviewConfirm {...base} />
      </AdminContext.Provider>,
    );
    const text = m.container.textContent ?? "";
    expect(text).toContain("Now, v4");
    expect(text).toContain("0.80%");
    expect(text).toContain("After, v5");
    expect(text).toContain("0.90%");
    expect(text).toContain("From 18:00 WAT today");
    expect(text).toContain("Payout cost review PC-09");
    expect(text).toContain("Ifeoma Nwosu, Operations");
    expect(text).toContain("Applies to quotes created after 18:00 WAT today.");
    await m.unmount();
  });

  it("confirms only once CONFIRM is typed", async () => {
    let ran = 0;
    const m = await mount(
      <AdminContext.Provider value={session()}>
        <ReviewConfirm {...base} onConfirm={async () => void ran++} />
      </AdminContext.Provider>,
    );
    const go = buttonNamed(m.container, "Schedule change");
    const input = must(m.container.querySelector<HTMLInputElement>("input"));
    expect(go.disabled).toBe(true);
    await type(input, "confirm");
    expect(go.disabled).toBe(true);
    await type(input, "CONFIRM");
    expect(go.disabled).toBe(false);
    await act(async () => go.click());
    expect(ran).toBe(1);
    await m.unmount();
  });

  it("shows a refusal in place, and asks for a passkey when the check has lapsed", async () => {
    const m = await mount(
      <AdminContext.Provider value={session()}>
        <ReviewConfirm
          {...base}
          onConfirm={async () => {
            throw new ApiError("CONFIG_SCHEDULE_PENDING", "A change to this setting is already scheduled. Cancel it first.", 409);
          }}
        />
      </AdminContext.Provider>,
    );
    await type(must(m.container.querySelector<HTMLInputElement>("input")), "CONFIRM");
    await act(async () => buttonNamed(m.container, "Schedule change").click());
    expect(m.container.querySelector('[role="alert"]')?.textContent).toBe("A change to this setting is already scheduled. Cancel it first.");
    await m.unmount();

    const lapsed = await mount(
      <AdminContext.Provider value={session("2000-01-01T00:00:00.000Z")}>
        <ReviewConfirm {...base} />
      </AdminContext.Provider>,
    );
    expect(lapsed.container.querySelector("[data-sudo]")).not.toBeNull();
    await type(must(lapsed.container.querySelector<HTMLInputElement>("input.in")), "CONFIRM");
    expect(buttonNamed(lapsed.container, "Schedule change").disabled).toBe(true);
    await lapsed.unmount();
  });
});
