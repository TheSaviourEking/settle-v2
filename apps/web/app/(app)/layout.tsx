import type { ReactNode } from "react";
import { ActivityProvider } from "../../components/ActivityProvider";
import { Rail } from "../../components/Rail";

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <ActivityProvider>
      <div className="shell">
        <Rail />
        {children}
      </div>
    </ActivityProvider>
  );
}
