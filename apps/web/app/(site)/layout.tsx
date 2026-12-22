import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { AppLink } from "../../components/Origins";
import { SupportLink } from "../../components/Support";
import { MarkSvg } from "../../components/site/Marks";
import { SiteHeader } from "../../components/site/SiteHeader";
import { cardMeta, PLAIN } from "../../lib/meta";
import "./site.css";

export async function generateMetadata(): Promise<Metadata> {
  const { openGraph, twitter } = cardMeta(PLAIN);
  // The picture is shared by every site page; the words are left out so each page's own title and description are used.
  return {
    openGraph: { type: "website", siteName: "Settle", images: openGraph?.images ?? [] },
    twitter: { card: "summary_large_image", images: twitter?.images ?? [] },
    // Only the real site is for search engines: a test copy must never be found instead of it.
    ...(process.env["NEXT_PUBLIC_SETTLE_ENV"] === "production" ? {} : { robots: { index: false, follow: false } }),
  };
}

/** The public site (`docs/v2/design/settle-site.html`): the landing page, pricing, security and the receipt check. */
export default function SiteLayout({ children }: { children: ReactNode }) {
  return (
    <div className="st stl-grain">
      <a className="st-skip" href="#main">
        Skip to content
      </a>
      <SiteHeader />
      <main id="main">{children}</main>
      <footer className="st-foot">
        <div className="st-wrap">
          <div className="st-foot-grid">
            <div>
              <span className="st-logo">
                <MarkSvg seed="settle" size={22} />
                Settle
              </span>
              <p className="st-dom">settleme.cash</p>
            </div>
            <nav aria-label="About Settle">
              <h2>Settle</h2>
              <ul>
                <li>
                  <Link href="/#how">How it works</Link>
                </li>
                <li>
                  <Link href="/pricing">Pricing</Link>
                </li>
                <li>
                  <Link href="/security">Security and limits</Link>
                </li>
                <li>
                  <Link href="/check">Check a receipt</Link>
                </li>
                <li>
                  <Link href="/#faq">Questions</Link>
                </li>
              </ul>
            </nav>
            <nav aria-label="Your account">
              <h2>Your account</h2>
              <ul>
                <li>
                  <AppLink href="/signup">Get your link</AppLink>
                </li>
                <li>
                  <AppLink href="/signin">Sign in</AppLink>
                </li>
                <li>
                  <AppLink href="/recover">Get back into your account</AppLink>
                </li>
              </ul>
            </nav>
          </div>
          <div className="st-foot-bot">
            <p>
              Settle is not a bank. Need help? Write to <SupportLink />.
            </p>
          </div>
        </div>
      </footer>
    </div>
  );
}
