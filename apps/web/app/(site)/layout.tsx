import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import type { ReactNode } from "react";
import { SupportLink } from "../../components/Support";
import { MarkSvg } from "../../components/site/Marks";
import { SiteHeader } from "../../components/site/SiteHeader";
import "./site.css";

// Only the real site is for search engines: a test copy must never be found instead of it.
export const metadata: Metadata = process.env["NEXT_PUBLIC_SETTLE_ENV"] === "production" ? {} : { robots: { index: false, follow: false } };

/** The public site (`docs/v2/design/settle-site.html`): the landing page, pricing, security and the receipt check. */
export default async function SiteLayout({ children }: { children: ReactNode }) {
  const signedIn = (await cookies()).has("settle_session");
  return (
    <div className="st stl-grain">
      <a className="st-skip" href="#main">
        Skip to content
      </a>
      <SiteHeader signedIn={signedIn} />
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
                  <Link href="/signup">Get your link</Link>
                </li>
                <li>
                  <Link href="/signin">Sign in</Link>
                </li>
                <li>
                  <Link href="/recover">Get back into your account</Link>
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
