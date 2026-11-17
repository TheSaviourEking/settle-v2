export class HandlerTimeout extends Error {
  constructor() {
    super("handler timed out");
    this.name = "HandlerTimeout";
  }
}

/** Rejects after `ms`. The work itself cannot be cancelled, so callers must treat it as possibly still running. */
export function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HandlerTimeout()), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
