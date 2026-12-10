import type { Metadata } from "next";
import type { ReactNode } from "react";

// The link carries a single-use token in its query: no referrer leaves this page, so the token never travels on.
export const metadata: Metadata = { title: "It wasn't me · Settle", referrer: "no-referrer" };

export default function NotMeLayout({ children }: { children: ReactNode }) {
  return children;
}
