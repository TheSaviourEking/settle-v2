import type { ReactNode } from "react";
import { ActivityProvider } from "../../components/ActivityProvider";
import { PushGuard } from "../../components/PushGuard";
import { Rail } from "../../components/Rail";

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <ActivityProvider>
      <PushGuard />
      <div className="shell">
        <Rail />
        {children}
      </div>
    </ActivityProvider>
  );
}
