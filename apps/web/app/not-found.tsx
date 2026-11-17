import { Screen } from "@settle/ui";
import Link from "next/link";
import { TopBar } from "../components/TopBar";

export default function NotFound() {
  return (
    <Screen className="app-col">
      <TopBar />
      <div className="nf">
        <h1 className="title">We can't find that page</h1>
        <p className="lede">Check the link you were sent. If it looks right, ask the person who sent it to share it again. Nothing has been taken from you.</p>
        <Link href="/" className="stl-btn stl-btn-line">
          Go to Settle
        </Link>
      </div>
    </Screen>
  );
}
