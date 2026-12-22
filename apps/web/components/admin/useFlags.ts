"use client";

import type { AdminPage, ConfigHistoryRow, ConfigView } from "@settle/contracts";
import { useCallback, useEffect, useState } from "react";
import { adminApi } from "../../lib/admin/api";

export type FlagsState = { view: ConfigView; history: ConfigHistoryRow[] };

/** The flags in effect, any scheduled flag version, and the flags' history, for the flag pages. */
export function useFlags(): { data: FlagsState | null; failed: boolean; reload: () => Promise<void> } {
  const [data, setData] = useState<FlagsState | null>(null);
  const [failed, setFailed] = useState(false);
  const reload = useCallback(async () => {
    try {
      const [view, history] = await Promise.all([adminApi<ConfigView>("/config"), adminApi<AdminPage<ConfigHistoryRow>>("/config/feature_flags/history")]);
      setData({ view, history: history.items });
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { data, failed, reload };
}
