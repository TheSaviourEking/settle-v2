"use client";

import { Mark, Screen } from "@settle/ui";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { TopBar } from "../../components/TopBar";
import { api, ApiError } from "../../lib/api";

interface Me {
  username: string;
  displayName: string;
}

/** A placeholder until the home screen is built: it proves the session works. */
export default function Home() {
  const router = useRouter();
  const [me, setMe] = useState<Me>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    api<Me>("/me")
      .then(setMe)
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
        else setError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
      });
  }, [router]);

  return (
    <Screen className="app-col">
      <TopBar />
      <div className="home app-viewin">
        {me ? (
          <>
            <Mark seed={me.username} size={72} framed />
            <h1>{me.displayName}</h1>
            <p>settleme.cash/{me.username}</p>
          </>
        ) : error ? (
          <p role="alert" className="app-warn">
            {error}
          </p>
        ) : (
          <p aria-live="polite">Loading</p>
        )}
      </div>
    </Screen>
  );
}
