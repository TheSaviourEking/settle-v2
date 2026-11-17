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

/** Top row of every screen: a way back (or the logo), and the theme switch. */
export function TopBar({ back }: { back?: string }) {
  return (
    <div className="app-top">
      {back ? (
        <Link href={back} className="stl-btn stl-btn-quiet">
          Back
        </Link>
      ) : (
        <Logo />
      )}
      <ThemeSwitch />
    </div>
  );
}
