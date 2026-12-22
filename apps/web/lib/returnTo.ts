/**
 * Where a person goes after signing in. "Open statement" in the monthly email is the one link that comes back to its
 * page. The value is in the address, so anyone can write it: only a statement's own path is taken, letter for letter,
 * and it can name no other site, page or query. Everything else is Home.
 */
const STATEMENT = /^\/statements\/[0-9]{4}-(?:0[1-9]|1[0-2])$/;

export const NEXT = "next";

/** The page to open once signed in, from what the address asks for. */
export const returnPath = (asked: string | null | undefined): string => (typeof asked === "string" && STATEMENT.test(asked) ? asked : "/home");

/** The sign-in page for someone who was at `path`. */
export const signInPath = (path: string): string => (STATEMENT.test(path) ? `/signin?${NEXT}=${path}` : "/signin");
