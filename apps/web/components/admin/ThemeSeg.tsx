"use client";

import { useEffect, useState } from "react";

type Theme = "light" | "dark";

const current = (): Theme => {
  const set = document.documentElement.dataset["theme"];
  if (set === "light" || set === "dark") return set;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
};

/** Light or dark, as the customer app keeps it: on <html> and in the settle_theme cookie, so the server renders it. */
export function ThemeSeg({ className }: { className?: string }) {
  const [theme, setTheme] = useState<Theme>("light");
  useEffect(() => setTheme(current()), []);
  const choose = (t: Theme) => {
    document.documentElement.dataset["theme"] = t;
    document.cookie = `settle_theme=${t}; path=/; max-age=31536000; samesite=lax`;
    setTheme(t);
  };
  return (
    <div className={className ? `seg ${className}` : "seg"} role="group" aria-label="Theme">
      {(["light", "dark"] as const).map((t) => (
        <button key={t} type="button" aria-pressed={theme === t} onClick={() => choose(t)}>
          {t === "light" ? "Light" : "Dark"}
        </button>
      ))}
    </div>
  );
}
