export interface Clock {
  now(): Date;
}
export interface IdGen {
  id(): string;
}
export interface RandomSource {
  bytes(n: number): Uint8Array;
  digits(n: number): string;
}

/** Structured logging. Implementations redact every field before it leaves the process. */
export interface Logger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>, err?: unknown): void;
  /** A logger that adds `fields` to every line. */
  child(fields: Record<string, unknown>): Logger;
}

/** Where unexpected errors go for alerting. Implementations redact context before sending. */
export interface ErrorReporter {
  capture(err: unknown, context?: Record<string, unknown>): void;
  /** An alert with no error object: sent at error level, grouped by `event`. Context is scrubbed like a capture's. */
  message(event: string, context?: Record<string, unknown>): void;
}
