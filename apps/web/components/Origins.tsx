"use client";

import Link from "next/link";
import { createContext, useContext, type ReactNode } from "react";
import type { Origins } from "../lib/hosts";

const Context = createContext<Origins>({ site: "", app: "" });
const LinkContext = createContext("");

/**
 * The two addresses, read by the server at run time (the root layout): for links that cross between them, and the
 * origin payment links are written with.
 */
export function OriginsProvider({ value, linkOrigin, children }: { value: Origins; linkOrigin: string; children: ReactNode }) {
  return (
    <Context.Provider value={value}>
      <LinkContext.Provider value={linkOrigin}>{children}</LinkContext.Provider>
    </Context.Provider>
  );
}
/** The origin a payment link is shown and copied with (`lib/config.ts`). */
export const useLinkOrigin = (): string => useContext(LinkContext);
export const useOrigins = (): Origins => useContext(Context);

interface CrossLinkProps {
  href: string;
  className?: string;
  children: ReactNode;
}

function CrossLink({ origin, href, ...rest }: CrossLinkProps & { origin: string }) {
  // A plain link across addresses: the router can't move between origins.
  return origin ? <a href={`${origin}${href}`} {...rest} /> : <Link href={href} {...rest} />;
}
/** To a page of the public site. */
export const SiteLink = (p: CrossLinkProps) => <CrossLink origin={useOrigins().site} {...p} />;
/** To sign-up, sign-in or a signed-in screen. */
export const AppLink = (p: CrossLinkProps) => <CrossLink origin={useOrigins().app} {...p} />;
