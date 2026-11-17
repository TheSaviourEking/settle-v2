"use client";

import { ThemeToggle } from "@settle/ui";

/** The shared light/dark switch; remembers the choice in the settle_theme cookie so the server can render it. */
export function ThemeSwitch() {
  return (
    <ThemeToggle
      onChange={(theme) => {
        document.cookie = `settle_theme=${theme}; path=/; max-age=31536000; samesite=lax`;
      }}
    />
  );
}
