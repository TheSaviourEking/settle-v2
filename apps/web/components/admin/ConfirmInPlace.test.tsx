// @vitest-environment jsdom
import { act, useState } from "react";
import { describe, expect, it } from "vitest";
import { AdminContext, type AdminSession } from "./AdminContext";
import { ConfirmInPlace } from "./ConfirmInPlace";
import { mount, must, press, settle } from "./dom";

const session: AdminSession = {
  me: { id: "a1", name: "Ifeoma Nwosu", email: "i@x.test", role: "operations", permissions: [], sudoUntil: "2999-01-01T00:00:00.000Z" },
  setSudoUntil: () => {},
  toast: () => {},
};

function Host() {
  const [open, setOpen] = useState(false);
  return (
    <AdminContext.Provider value={session}>
      <button type="button" onClick={() => setOpen(true)}>
        Freeze user
      </button>
      <ConfirmInPlace open={open} title="Freeze Ada?" button="Freeze" sudo={false} extra={<input aria-label="Amount" />} onConfirm={async () => {}} onCancel={() => setOpen(false)} />
    </AdminContext.Provider>
  );
}

describe("<ConfirmInPlace>", () => {
  it("Esc cancels it and focus goes back to the button that opened it", async () => {
    const m = await mount(<Host />);
    const opener = must(m.container.querySelector("button"));
    opener.focus();
    await act(async () => opener.click());
    await settle();
    expect(document.activeElement?.tagName).toBe("TEXTAREA");
    await press("Escape");
    await settle();
    expect(m.container.querySelector("textarea")).toBeNull();
    expect(document.activeElement).toBe(opener);
    await m.unmount();
  });

  it("never takes focus from a field the admin already moved to", async () => {
    const m = await mount(<Host />);
    const opener = must(m.container.querySelector("button"));
    opener.focus();
    await act(async () => opener.click());
    const amount = must(m.container.querySelector("input"));
    amount.focus();
    await settle();
    expect(document.activeElement).toBe(amount);
    await m.unmount();
  });
});
