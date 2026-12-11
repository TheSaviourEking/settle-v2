// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { must, mount, settle } from "./dom";

vi.mock("next/navigation", () => ({ usePathname: () => "/admin", useRouter: () => ({ push: () => {} }) }));
const { default: ConsoleLayout } = await import("../../app/admin/(console)/layout");

const ME = { id: "a1", name: "Ifeoma Nwosu", email: "i@x.test", role: "operations", permissions: ["view"], sudoUntil: "2026-01-01T00:00:00.000Z" };
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

afterEach(() => vi.unstubAllGlobals());

describe("the console layout", () => {
  it("shows a banner with a retry when /me fails for a reason other than an ended session", async () => {
    const fetch = vi.fn(async () => answer(500, { error: { code: "INTERNAL", message: "boom" } }));
    vi.stubGlobal("fetch", fetch);
    const m = await mount(
      <ConsoleLayout>
        <p>Page body</p>
      </ConsoleLayout>,
    );
    await settle();
    const alert = m.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Couldn’t load your session");
    expect(m.container.textContent).not.toContain("Page body");

    fetch.mockImplementation(async () => answer(200, ME));
    const retry = must([...m.container.querySelectorAll("button")].find((b) => b.textContent === "Retry now"));
    await act(async () => retry.click());
    await settle();
    expect(m.container.querySelector('[role="alert"]')).toBeNull();
    expect(m.container.textContent).toContain("Page body");
    await m.unmount();
  });
});
