"use client";

import { Mark } from "@settle/ui";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { NAV, navFor } from "../lib/nav";
import { firstPaymentGate } from "../lib/useActivity";
import { useAppActivity } from "./ActivityProvider";
import { ThemeSwitch } from "./ThemeSwitch";
import { Logo } from "./TopBar";

/** The laptop menu, on every signed-in screen from 720px. On a phone it is not shown: Home and Back do its job. */
export function Rail() {
  const { me, items } = useAppActivity();
  const current = navFor(usePathname());
  // As on Home: Cash out and Send open after the first payment.
  const gated = firstPaymentGate(me, items);
  return (
    <aside className="rail" aria-label="Menu">
      <Logo />
      <nav aria-label="Main">
        {NAV.map((n) =>
          gated && (n.href === "/cash-out" || n.href === "/send") ? (
            <span key={n.href} className="rail-off">
              {n.label}
            </span>
          ) : (
            <Link key={n.href} href={n.href} aria-current={current === n.href ? "page" : undefined}>
              {n.label}
            </Link>
          ),
        )}
      </nav>
      <div className="rail-foot">
        <ThemeSwitch />
        {me ? (
          <div className="rail-me">
            <Mark seed={me.username} size={34} framed />
            <span>
              <span className="rail-name">{me.displayName}</span>
              <span className="small">@{me.username}</span>
            </span>
          </div>
        ) : null}
      </div>
    </aside>
  );
}
