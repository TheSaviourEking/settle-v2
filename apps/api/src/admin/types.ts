import type { AdminCaller } from "@settle/application";
import type { AdminEnv } from "@settle/config";
import type { Clock, Logger, Notifier, PasskeyVerifier, RandomSource, UnitOfWork } from "@settle/ports";

export type AdminAppEnv = {
  Variables: {
    /** The access log's id for this request (requestLog). */
    requestId: string;
    /** Who is calling, set by `requireAdmin`: the session's actor, its `requestId` and its sudo window. */
    admin: AdminCaller;
  };
};

/** Everything admin-api's HTTP layer needs. Built by admin/compose.ts. */
export type AdminDeps = {
  env: Pick<AdminEnv, "adminOrigin" | "adminRpId" | "trustProxy" | "settleEnv">;
  uow: UnitOfWork;
  clock: Clock;
  random: RandomSource;
  /** WebAuthn, checked against `adminRpId` and `adminOrigin`. */
  passkeys: PasskeyVerifier;
  /** Email only: invites are sent directly (D29). */
  notifier: Notifier;
  /** Structured logger (access log, errors). Absent: nothing is logged. */
  logger?: Logger;
  /** Overrides where error reports go; tests use it. Default: `logger`. */
  log?: (message: string, err: unknown) => void;
};
