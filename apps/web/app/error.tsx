"use client";

import { Screen } from "@settle/ui";
import { TopBar } from "../components/TopBar";

export default function ErrorPage({ reset }: { error: Error; reset: () => void }) {
  return (
    <Screen className="app-col">
      <TopBar />
      <div className="nf">
        <h1 className="title">This page isn't loading</h1>
        <p className="lede">That's on our side. Nothing has been taken from you and no payment has been started. Try again in a moment.</p>
        <button type="button" className="stl-btn stl-btn-line" onClick={reset}>
          Try again
        </button>
      </div>
    </Screen>
  );
}
