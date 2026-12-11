import type { Logger } from "@settle/ports";
import { Hono } from "hono";
import { handleError, handleNotFound } from "../middleware/errors.js";
import { API_BODY_LIMIT, limitBody } from "../middleware/rawBody.js";
import { requestLog } from "../middleware/requestLog.js";
import { authRoutes } from "./routes/auth.js";
import { caseRoutes } from "./routes/cases.js";
import { configRoutes } from "./routes/config.js";
import { readRoutes } from "./routes/reads.js";
import { reconRoutes } from "./routes/recon.js";
import { teamRoutes } from "./routes/team.js";
import { userRoutes } from "./routes/users.js";
import type { AdminAppEnv, AdminDeps } from "./types.js";

/** Real errors go to `logger.error`; a rejection's detail text is only a warning. */
const loggerLog =
  (logger: Logger | undefined) =>
  (message: string, err: unknown): void => {
    if (!logger) return;
    if (err instanceof Error) logger.error("admin.error", { message }, err);
    else logger.warn("admin.rejected", { message, ...(err === undefined ? {} : { detail: err }) });
  };

/**
 * admin-api (D12): the console's routes under `/v1`, plus `/healthz`. Same-origin only (the console is served from the
 * same admin host), so there is no CORS. Bodies are at most 64 KB, and nothing is cached.
 */
export function createAdminApp(deps: AdminDeps): Hono<AdminAppEnv> {
  const app = new Hono<AdminAppEnv>();
  const log = (message: string, err: unknown): void => (deps.log ?? loggerLog(deps.logger))(message, err);
  if (deps.logger) app.use("*", requestLog<AdminAppEnv>(deps.logger));
  app.onError(handleError(log));
  app.notFound(handleNotFound);

  app.get("/healthz", (c) => c.json({ ok: true }));

  const v1 = new Hono<AdminAppEnv>();
  v1.use("*", limitBody(API_BODY_LIMIT));
  v1.use("*", async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
  });
  v1.route("/", authRoutes(deps));
  v1.route("/", configRoutes(deps));
  v1.route("/", readRoutes(deps));
  v1.route("/", userRoutes(deps));
  v1.route("/", reconRoutes(deps));
  v1.route("/", caseRoutes(deps));
  v1.route("/", teamRoutes(deps));

  app.route("/v1", v1);
  return app;
}
