"use client";

import type { AdminMe, AdminPermission } from "@settle/contracts";
import { createContext, useContext } from "react";

export type AdminSession = {
  me: AdminMe;
  /** After a passkey check: changes need no new one until this time. */
  setSudoUntil: (iso: string) => void;
  toast: (message: string) => void;
  /** After a kill switch is used: the console reads the banner again. */
  killChanged?: () => void;
};

export const AdminContext = createContext<AdminSession | null>(null);

/** The signed-in admin, inside the console layout. */
export function useAdmin(): AdminSession {
  const s = useContext(AdminContext);
  if (!s) throw new Error("useAdmin outside the console layout");
  return s;
}

/** A page-level action: shown only when the admin's role holds the permission. */
export const mayDo = (me: AdminMe, p: AdminPermission): boolean => me.permissions.includes(p);
