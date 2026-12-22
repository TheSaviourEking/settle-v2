"use client";

import { MarkSvg } from "@settle/ui";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ThemeSwitch } from "../ThemeSwitch";

const LINKS = [
  { href: "/#how", label: "How it works" },
  { href: "/pricing", label: "Pricing" },
  { href: "/security", label: "Security" },
  { href: "/check", label: "Check a receipt" },
] as const;

/** `signedIn` is only whether a session cookie came with the request; Home's own check decides the rest. */
export function SiteHeader({ signedIn }: { signedIn: boolean }) {
  const path = usePathname();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => setOpen(false), [path]);
  useEffect(() => {
    if (!open) return;
    // The menu covers the page, so the page neither scrolls nor takes focus behind it.
    const behind = document.querySelectorAll<HTMLElement>(".st > main, .st > footer");
    behind.forEach((e) => (e.inert = true));
    const { overflow } = document.documentElement.style;
    document.documentElement.style.overflow = "hidden";
    // Turned or widened to a laptop's width, there is no menu to close.
    const wide = window.matchMedia("(min-width: 900px)");
    const widened = () => setOpen(false);
    wide.addEventListener("change", widened);
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      wide.removeEventListener("change", widened);
      document.documentElement.style.overflow = overflow;
      behind.forEach((e) => (e.inert = false));
    };
  }, [open]);

  const links = LINKS.map((l) => (
    <Link key={l.href} href={l.href} onClick={() => setOpen(false)} aria-current={path === l.href ? "page" : undefined}>
      {l.label}
    </Link>
  ));
  return (
    <>
      <header className="st-top">
        <div className="st-wrap">
          <Link href="/" className="st-logo" aria-label="Settle, home">
            <MarkSvg seed="settle" size={22} />
            Settle
          </Link>
          <nav className="st-nav" aria-label="Site">
            {links}
          </nav>
          <div className="st-top-r">
            <span className="st-top-theme">
              <ThemeSwitch />
            </span>
            {signedIn ? (
              <Link href="/home" className="st-btn st-btn-ink">
                Open Settle
              </Link>
            ) : (
              <>
                <Link href="/signin" className="st-btn-quiet st-signin">
                  Sign in
                </Link>
                <Link href="/signup" className="st-btn st-btn-ink">
                  Get your link
                </Link>
              </>
            )}
            <button ref={button} type="button" className="st-menu-btn" aria-expanded={open} aria-controls="site-menu" onClick={() => setOpen(!open)}>
              {open ? "Close" : "Menu"}
            </button>
          </div>
        </div>
      </header>
      <nav id="site-menu" className={open ? "st-menu open" : "st-menu"} aria-label="Menu">
        <div className="st-wrap">
          {links}
          <div className="st-mrow">
            {signedIn ? (
              <span />
            ) : (
              <Link href="/signin" className="st-menu-signin">
                Sign in
              </Link>
            )}
            <ThemeSwitch />
          </div>
        </div>
      </nav>
    </>
  );
}
