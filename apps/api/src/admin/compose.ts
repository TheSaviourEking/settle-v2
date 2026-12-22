import { createWebAuthnVerifier } from "@settle/adapter-webauthn";
import type { AdminEnv } from "@settle/config";
import { createDb, createUnitOfWork, fieldCipherForEnv, type Db } from "@settle/persistence";
import { observabilityFromEnv } from "@settle/observability";
import type { Clock, ErrorReporter, Logger, Notifier, PasskeyVerifier } from "@settle/ports";
import type { Hono } from "hono";
import { emailOnlyNotifier } from "../compose.js";
import { systemClock, systemRandom } from "../system.js";
import { createAdminApp } from "./app.js";
import type { AdminAppEnv, AdminDeps } from "./types.js";

export type ComposedAdmin = { app: Hono<AdminAppEnv>; services: AdminDeps; close(): Promise<void> };

export type ComposeAdminOptions = {
  /** Tests: the admin connection. Default: DATABASE_ADMIN_URL. */
  db?: Db;
  clock?: Clock;
  logger?: Logger;
  reporter?: ErrorReporter;
  /** Tests: the fake verifier. Default: the WebAuthn adapter (passkeys are local crypto, in every mode). */
  passkeys?: PasskeyVerifier;
  /** Tests: the invite email. Default: email routed as the api routes it. */
  notifier?: Notifier;
  log?: (message: string, err: unknown) => void;
  fetch?: typeof fetch;
};

/**
 * admin-api's composition root: the admin database login (settle_admin_login, never the app login), WebAuthn bound to
 * ADMIN_RP_ID and ADMIN_ORIGIN, email routed as the api routes it, and the `admin` logger (alerting wrapped).
 */
export async function composeAdmin(env: AdminEnv, opts: ComposeAdminOptions = {}): Promise<ComposedAdmin> {
  const logger = opts.logger ?? observabilityFromEnv("admin", env, opts.reporter ? { reporter: opts.reporter } : {}).log;
  const db = opts.db ?? createDb(env.databaseAdminUrl);
  const uow = createUnitOfWork(db, { cipher: fieldCipherForEnv(env), log: logger });
  const services: AdminDeps = {
    env,
    uow,
    clock: opts.clock ?? systemClock,
    random: systemRandom,
    passkeys: opts.passkeys ?? createWebAuthnVerifier(),
    notifier: opts.notifier ?? emailOnlyNotifier(env, db, logger, opts.fetch ? { fetch: opts.fetch } : {}),
    logger,
    ...(opts.log ? { log: opts.log } : {}),
  };
  return {
    app: createAdminApp(services),
    services,
    close: async () => {
      if (!opts.db) await db.$client.end();
    },
  };
}
