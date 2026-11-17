import type { HTMLAttributes } from "react";

/** Page shell: ground colour, Paper grain, 16px gutter, mobile-first column. */
export function Screen({ className, children, ...rest }: HTMLAttributes<HTMLElement>) {
  return (
    <main className={className ? `stl-screen stl-grain ${className}` : "stl-screen stl-grain"} {...rest}>
      {children}
    </main>
  );
}
