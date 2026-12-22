import type { Metadata, Viewport } from "next";
import { Geist } from "next/font/google";
import { cookies } from "next/headers";
import type { ReactNode } from "react";
import "@settle/ui/tokens.css";
import "@settle/ui/components.css";
import { OriginsProvider } from "../components/Origins";
import { readOrigins } from "../lib/hosts";
import "./globals.css";

const geist = Geist({ subsets: ["latin"], variable: "--font-geist", display: "swap" });

export const metadata: Metadata = {
  title: "Settle",
  description: "Get paid by anyone, anywhere. Keep it in dollars, or cash out in seconds.",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export default async function RootLayout({ children }: { children: ReactNode }) {
  // The saved choice wins; with none, the tokens follow the system setting.
  const saved = (await cookies()).get("settle_theme")?.value;
  const theme = saved === "light" || saved === "dark" ? saved : undefined;
  return (
    <html lang="en" className={geist.variable} {...(theme ? { "data-theme": theme } : {})} suppressHydrationWarning>
      <body>
        <OriginsProvider value={readOrigins(process.env)}>{children}</OriginsProvider>
      </body>
    </html>
  );
}
