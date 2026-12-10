import type { Metadata } from "next";
import type { ReactNode } from "react";

// No referrer leaves this page: nothing about the recovery travels with a link out of it.
export const metadata: Metadata = { title: "Account recovery · Settle", referrer: "no-referrer" };

export default function RecoverLayout({ children }: { children: ReactNode }) {
  return children;
}
