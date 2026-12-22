"use client";

import { MarkSvg } from "@settle/ui";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { AppLink } from "../Origins";
import { ThemeSwitch } from "../ThemeSwitch";

const LINKS = [
  { href: "/#how", label: "How it works" },
  { href: "/pricing", label: "Pricing" },
  { href: "/security", label: "Security" },
  { href: "/check", label: "Check a receipt" },
] as const;

/** The site is never told who is signed in. "Sign in" opens the app's Home, which asks for a sign-in only when there is none. */
export function SiteHeader() {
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
            <AppLink href="/home" className="st-btn-quiet st-signin">
              Sign in
            </AppLink>
            <AppLink href="/signup" className="st-btn st-btn-ink">
              Get your link
            </AppLink>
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
            <AppLink href="/home" className="st-menu-signin">
              Sign in
            </AppLink>
            <ThemeSwitch />
          </div>
        </div>
      </nav>
    </>
  );
}
