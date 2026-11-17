export type Outcome<T> =
  | { kind: "ok"; value: T }
  | { kind: "rejected"; code: string; message: string }
  | { kind: "unknown"; evidence: string };

export const ok = <T>(value: T): Outcome<T> => ({ kind: "ok", value });
export const rejected = <T = never>(code: string, message: string): Outcome<T> => ({
  kind: "rejected",
  code,
  message,
});
export const unknown = <T = never>(evidence: string): Outcome<T> => ({ kind: "unknown", evidence });
