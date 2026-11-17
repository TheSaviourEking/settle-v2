import type { ReactNode } from "react";
import { ActivityProvider } from "../../components/ActivityProvider";

export default function AppLayout({ children }: { children: ReactNode }) {
  return <ActivityProvider>{children}</ActivityProvider>;
}
