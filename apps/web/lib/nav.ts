export const NAV = [
  { href: "/home", label: "Home" },
  { href: "/cash-out", label: "Cash out" },
  { href: "/send", label: "Send" },
  { href: "/requests", label: "Links and requests" },
  { href: "/settings", label: "Settings" },
] as const;

export type NavHref = (typeof NAV)[number]["href"];

const under = (path: string, base: string): boolean => path === base || path.startsWith(`${base}/`);

/** Which menu item the page belongs to. One payment's page belongs to Home, where its row is. */
export function navFor(path: string): NavHref | undefined {
  if (under(path, "/activity")) return "/home";
  if (under(path, "/links")) return "/requests";
  return NAV.find((n) => under(path, n.href))?.href;
}
