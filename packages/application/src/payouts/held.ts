import type { Logger } from "@settle/ports";

/** How many held jobs this process remembers having warned about; the oldest is forgotten first. */
const REMEMBERED = 10_000;
const warned = new Set<string>();

/**
 * D9: a job held by a frozen or locked account. The first hold this process sees for a job logs `${event}_first`
 * at warn, so ops sees it; each later look logs `event` at info. Per process: a restart, or another worker
 * process, warns once more. `fields` carry ids and the block code only.
 */
export function logHeld(log: Logger, event: string, subjectId: string, fields: Record<string, string>): void {
  const key = `${event}:${subjectId}`;
  if (warned.has(key)) {
    log.info(event, fields);
    return;
  }
  if (warned.size >= REMEMBERED) {
    const oldest = warned.values().next();
    if (!oldest.done) warned.delete(oldest.value);
  }
  warned.add(key);
  log.warn(`${event}_first`, fields);
}
