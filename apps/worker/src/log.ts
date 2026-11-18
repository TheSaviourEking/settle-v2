/** An error's class name only: handler errors may echo provider or user data in their messages. */
export const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);
