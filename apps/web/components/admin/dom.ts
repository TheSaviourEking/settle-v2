import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

// For the components' DOM tests (jsdom): React's act() wants to know it runs in a test.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Mounts `node` in a fresh container; `unmount` removes it. */
export async function mount(node: ReactNode): Promise<{ root: Root; container: HTMLElement; unmount: () => Promise<void> }> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  return {
    root,
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

/** Lets timers and effects run (the components focus after a short delay). */
export const settle = (ms = 80): Promise<void> =>
  act(async () => {
    await new Promise<void>((r) => setTimeout(r, ms));
  });

/** The element, or a failed test when it is missing. */
export function must<T>(x: T | null | undefined, what = "element"): T {
  if (x === null || x === undefined) throw new Error(`missing ${what}`);
  return x;
}

export const press = (key: string, opts: KeyboardEventInit = {}): Promise<void> =>
  act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...opts }));
  });
