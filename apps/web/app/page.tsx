import { Coin, Screen } from "@settle/ui";
import Link from "next/link";
import { TopBar } from "../components/TopBar";

export default function Welcome() {
  return (
    <Screen className="app-col">
      <TopBar />
      <div className="wl">
        <div className="wl-stage" role="img" aria-label="Settle's mark, drawn on a coin">
          <Coin seed="settle" size={248} />
        </div>
        <div className="wl-copy">
          <h1 className="wl-h">Get paid by anyone, anywhere.</h1>
          <p className="wl-sub">Keep it in dollars, or cash out in seconds.</p>
          <div className="wl-actions">
            <Link href="/signup" className="stl-btn stl-btn-primary stl-btn-block">
              Get started
            </Link>
            <Link href="/signin" className="stl-btn stl-btn-quiet">
              Log in
            </Link>
          </div>
        </div>
      </div>
    </Screen>
  );
}
