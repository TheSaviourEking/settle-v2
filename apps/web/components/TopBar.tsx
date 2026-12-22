import { MarkSvg } from "@settle/ui";
import Link from "next/link";
import { SiteLink } from "./Origins";
import { ThemeSwitch } from "./ThemeSwitch";

export function Logo() {
  return (
    <span className="app-logo">
      <MarkSvg seed="settle" size={20} />
      Settle
    </span>
  );
}

/**
 * Top row of every screen: a way back (or the logo), and the theme switch. On a laptop the logo always holds the
 * corner and the way back moves above the content; signed in, the menu replaces the whole row (globals.css).
 */
export function TopBar({ back }: { back?: string }) {
  // "/" is the public site's landing page, on its own address.
  const To = back === "/" ? SiteLink : Link;
  const link = back ? (
    <To href={back} className="stl-btn stl-btn-quiet">
      Back
    </To>
  ) : null;
  return (
    <>
      <div className={back ? "app-top has-back" : "app-top"}>
        {link}
        <Logo />
        <ThemeSwitch />
      </div>
      {link ? <div className="app-back">{link}</div> : null}
    </>
  );
}
