"use client";

import { useEffect, useState } from "react";

type Theme = "light" | "dark";

function effectiveTheme(): Theme {
  const set = document.documentElement.dataset["theme"];
  if (set === "light" || set === "dark") return set;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function ThemeToggle({ onChange }: { onChange?: (theme: Theme) => void } = {}) {
  const [theme, setTheme] = useState<Theme>("light");
  useEffect(() => setTheme(effectiveTheme()), []);

  const choose = (next: Theme) => {
    document.documentElement.dataset["theme"] = next;
    setTheme(next);
    onChange?.(next);
  };

  return (
    <div className="stl-seg" role="group" aria-label="Theme">
      {(["light", "dark"] as const).map((t) => (
        <button
          key={t}
          type="button"
          className="stl-seg-btn"
          aria-pressed={theme === t}
          onClick={() => choose(t)}
        >
          {t === "light" ? "Light" : "Dark"}
        </button>
      ))}
    </div>
  );
}
