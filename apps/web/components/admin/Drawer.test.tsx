// @vitest-environment jsdom
import { act, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { mount, must, press, settle } from "./dom";
import { Drawer } from "./Drawer";

let bump: () => void = () => {};
function Parent() {
  const [n, setN] = useState(0);
  bump = () => setN((x) => x + 1);
  return (
    <>
      <button type="button">Opener {n}</button>
      {/* An inline onClose: a new function on every render. */}
      <Drawer open title="Details" onClose={() => {}} foot={<button type="button">Last</button>}>
        <input aria-label="Field" />
      </Drawer>
    </>
  );
}

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

describe("<Drawer>", () => {
  it("typing keeps focus across a parent re-render", async () => {
    const m = await mount(<Parent />);
    cleanup = m.unmount;
    await settle();
    const field = must(m.container.querySelector<HTMLInputElement>("input"));
    field.focus();
    await act(async () => bump());
    await settle();
    expect(document.activeElement).toBe(field);
  });

  it("Tab wraps inside the drawer, both ways", async () => {
    const m = await mount(<Parent />);
    cleanup = m.unmount;
    await settle();
    const close = must([...m.container.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Close")));
    const last = must([...m.container.querySelectorAll("button")].find((b) => b.textContent === "Last"));
    expect(document.activeElement).toBe(close);
    last.focus();
    await press("Tab");
    expect(document.activeElement).toBe(close);
    await press("Tab", { shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("never takes focus from a field the admin already moved to", async () => {
    const m = await mount(<Parent />);
    cleanup = m.unmount;
    const field = must(m.container.querySelector<HTMLInputElement>("input"));
    field.focus();
    await settle();
    expect(document.activeElement).toBe(field);
  });
});
