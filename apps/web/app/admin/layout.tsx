import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./admin.css";

export const metadata: Metadata = {
  title: "Settle Admin",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * Every console page. The console's own tokens and CSS (admin.css, from the drawing) apply inside `.adm` only, so the
 * customer screens' classes never reach it. Deployed, the console is served on its own host (Caddy); the main hosts
 * answer /admin with a 404.
 */
export default function AdminLayout({ children }: { children: ReactNode }) {
  return <div className="adm">{children}</div>;
}
