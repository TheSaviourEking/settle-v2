import type { Metadata, Viewport } from "next";
import { Geist } from "next/font/google";
import { cookies } from "next/headers";
import type { ReactNode } from "react";
import { OriginsProvider } from "../components/Origins";
import { readOrigins } from "../lib/hosts";
import { PLAIN_DESCRIPTION, siteOrigin } from "../lib/meta";
import { requestLinkOrigin } from "../lib/server";
import "./globals.css";

const geist = Geist({ subsets: ["latin"], variable: "--font-geist", display: "swap" });

/** A function, not a constant: one image runs on staging and production, so the address is read per request. */
export async function generateMetadata(): Promise<Metadata> {
  const site = siteOrigin(process.env);
  return { title: "Settle", description: PLAIN_DESCRIPTION, icons: { apple: "/apple-touch-icon.png" }, ...(site ? { metadataBase: new URL(site) } : {}) };
}

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export default async function RootLayout({ children }: { children: ReactNode }) {
  // The saved choice wins; with none, the tokens follow the system setting.
  const saved = (await cookies()).get("settle_theme")?.value;
  const theme = saved === "light" || saved === "dark" ? saved : undefined;
  return (
    <html lang="en" className={geist.variable} {...(theme ? { "data-theme": theme } : {})} suppressHydrationWarning>
      <body>
        <OriginsProvider value={readOrigins(process.env)} linkOrigin={await requestLinkOrigin()}>{children}</OriginsProvider>
      </body>
    </html>
  );
}
