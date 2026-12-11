"use client";

import type { ConfigView } from "@settle/contracts";
import Link from "next/link";
import { useEffect, useState } from "react";
import { adminApi } from "../../lib/admin/api";
import { FLAG_INFO, type FlagKey } from "../../lib/admin/settings";

const KILLS: FlagKey[] = ["payoutsPaused", "sendsPaused"];

/**
 * The banner across the console while a kill switch is on (`#killBanner` in the drawing). Read again whenever `tick`
 * changes: the layout bumps it on every page and after a kill switch is used.
 */
export function KillBanner({ tick }: { tick: string }) {
  const [on, setOn] = useState<FlagKey[]>([]);
  useEffect(() => {
    let live = true;
    // An answer it cannot read leaves the banner as it was: the flag pages say what failed.
    adminApi<ConfigView>("/config")
      .then((v) => KILLS.filter((k) => v.kinds.feature_flags.value[k]))
      .then(
        (paused) => live && setOn(paused),
        () => undefined,
      );
    return () => {
      live = false;
    };
  }, [tick]);
  return (
    <div className={on.length ? "kill-banner on" : "kill-banner"} role="status">
      {on.map((k) => (
        <span key={k} style={{ display: "contents" }}>
          <span>
            <b>{FLAG_INFO[k].kill?.noun} are paused for everyone.</b> Kill switch on {k}.
          </span>
          <Link className="link" href={`/admin/flags/${k}`}>
            Resume
          </Link>
        </span>
      ))}
    </div>
  );
}
