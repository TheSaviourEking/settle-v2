import { MarkSvg } from "@settle/ui";
import Link from "next/link";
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
  const link = back ? (
    <Link href={back} className="stl-btn stl-btn-quiet">
      Back
    </Link>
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
