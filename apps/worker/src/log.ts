/**
 * The only fields a log line may carry. Anything else (payloads, contacts, amounts, names) cannot be
 * expressed, so it cannot leak: redaction is by construction, not by filtering.
 */
export type LogFields = {
  topic?: string;
  key?: string;
  outcome?: string;
  chain?: string;
  count?: number;
  hinted?: number;
  /** An error's class name only, never its message (messages can echo provider or user data). */
  errorName?: string;
};

export type Logger = (event: string, fields?: LogFields) => void;

/** One JSON object per line on stdout. */
export const jsonLogger: Logger = (event, fields = {}) => {
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields }));
};

export const silentLogger: Logger = () => {};

export const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);
