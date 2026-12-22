import type { ReactNode } from "react";
import { SettingsList } from "../../../components/SettingsList";

/** On a laptop the list stays and the page opens beside it. On a phone the list is the /settings screen by itself. */
export default function SettingsLayout({ children }: { children: ReactNode }) {
  return (
    <div className="split">
      <SettingsList />
      {children}
    </div>
  );
}
