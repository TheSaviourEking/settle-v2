import { createHash, timingSafeEqual } from "node:crypto";
import type { Logger } from "@settle/ports";
import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { handleError, handleNotFound } from "./middleware/errors.js";
import { requestLog } from "./middleware/requestLog.js";
import { API_BODY_LIMIT, HOOK_BODY_LIMIT, limitBody, rawBody, UPLOAD_BODY_LIMIT, UPLOAD_PATHS } from "./middleware/rawBody.js";
import { activityRoutes } from "./routes/activity.js";
import { authRoutes } from "./routes/auth.js";
import { cashoutRoutes } from "./routes/cashout.js";
import { bankRoutes } from "./routes/banks.js";
import { healthRoutes } from "./routes/health.js";
import { hookRoutes } from "./routes/hooks.js";
import { linkRoutes } from "./routes/links.js";
import { limitRoutes } from "./routes/limits.js";
import { meRoutes } from "./routes/me.js";
import { notMeRoutes } from "./routes/notMe.js";
import { notificationRoutes } from "./routes/notifications.js";
import { peopleRoutes } from "./routes/people.js";
import { publicRoutes } from "./routes/public.js";
import { receiptRoutes } from "./routes/receipts.js";
import { recoveryRoutes } from "./routes/recovery.js";
import { requestRoutes } from "./routes/requests.js";
import { sendRoutes } from "./routes/sends.js";
import { signupRoutes } from "./routes/signup.js";
import { statementRoutes } from "./routes/statements.js";
import { stepUpRoutes } from "./routes/stepUp.js";
import { testRoutes } from "./routes/testing.js";
import { verifyRoutes } from "./routes/verify.js";
import { withdrawalRoutes } from "./routes/withdrawals.js";
import type { AppDeps, AppEnv, Fakes } from "./types.js";

/** Real errors go to `logger.error` (and so to the reporter); a rejection's detail text is only a warning. */
const loggerLog =
  (logger: Logger | undefined) =>
  (message: string, err: unknown): void => {
    if (!logger) return;
    if (err instanceof Error) logger.error("api.error", { message }, err);
    else logger.warn("api.rejected", { message, ...(err === undefined ? {} : { detail: err }) });
  };

/** The fakes' HTTP surface needs fake providers, SETTLE_ENV other than production and ENABLE_TEST_ROUTES. Anything else: absent (404). */
export function testSurface(deps: AppDeps): Fakes | undefined {
  const { providers, settleEnv, enableTestRoutes } = deps.env;
  return deps.fakes && providers === "fake" && settleEnv !== "production" && enableTestRoutes ? deps.fakes : undefined;
}

const sha = (s: string): Buffer => createHash("sha256").update(s).digest();

/** On staging the test routes also need `x-settle-test-key: TEST_ROUTES_KEY`; a missing or wrong key is a 404. */
function testRoutesKeyGate(deps: AppDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const { settleEnv, testRoutesKey } = deps.env;
    if (settleEnv === "staging") {
      const sent = c.req.header("x-settle-test-key");
      if (!testRoutesKey || !sent || !timingSafeEqual(sha(sent), sha(testRoutesKey))) return handleNotFound(c);
    }
    await next();
  };
}

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Resolved per call: tests swap `deps.log` after the app is built.
  const log = (message: string, err: unknown): void => (deps.log ?? loggerLog(deps.logger))(message, err);
  if (deps.logger) app.use("*", requestLog(deps.logger));
  app.onError(handleError(log));
  app.notFound(handleNotFound);

  const v1 = new Hono<AppEnv>();
  const isHook = (path: string): boolean => path.startsWith("/v1/hooks/");

  // Webhooks: exact bytes, 256 KB. The two document routes: their photos. Everything else: small JSON, the web
  // origin only, never cached.
  v1.use("/hooks/*", limitBody(HOOK_BODY_LIMIT), rawBody);
  const apiLimit = limitBody(API_BODY_LIMIT);
  const uploadLimit = limitBody(UPLOAD_BODY_LIMIT);
  const apiCors = cors({
    origin: deps.env.webOrigin,
    credentials: true,
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["content-type", "authorization", "x-settle-ticket"],
    maxAge: 600,
  });
  v1.use("*", (c, next) => (isHook(c.req.path) ? next() : apiCors(c, next)));
  v1.use("*", (c, next) => (isHook(c.req.path) ? next() : UPLOAD_PATHS.has(c.req.path) ? uploadLimit(c, next) : apiLimit(c, next)));
  // x-forwarded-for is ignored without TRUST_PROXY; say so once, since it usually means a misconfigured proxy.
  let warnedForwarded = false;
  v1.use("*", async (c, next) => {
    if (!deps.env.trustProxy && !warnedForwarded && c.req.header("x-forwarded-for") !== undefined) {
      warnedForwarded = true;
      log("x-forwarded-for received but TRUST_PROXY is false: the header is ignored and the socket address is used", undefined);
    }
    await next();
  });
  v1.use("*", async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
  });

  // Probes: no rate limit on purpose (they are on the router, not behind limitByIp).
  v1.route("/", healthRoutes(deps));
  v1.route("/", authRoutes(deps));
  v1.route("/", signupRoutes(deps));
  v1.route("/", bankRoutes(deps));
  v1.route("/", meRoutes(deps));
  v1.route("/", notificationRoutes(deps));
  v1.route("/", activityRoutes(deps));
  v1.route("/", statementRoutes(deps));
  v1.route("/", linkRoutes(deps));
  v1.route("/", cashoutRoutes(deps));
  v1.route("/", peopleRoutes(deps));
  v1.route("/", sendRoutes(deps));
  v1.route("/", withdrawalRoutes(deps));
  v1.route("/", requestRoutes(deps));
  v1.route("/", stepUpRoutes(deps));
  v1.route("/", receiptRoutes(deps));
  v1.route("/", verifyRoutes(deps));
  v1.route("/", limitRoutes(deps));
  v1.route("/", recoveryRoutes(deps));
  v1.route("/", notMeRoutes(deps));
  v1.route("/", hookRoutes(deps));

  v1.route("/", publicRoutes(deps));
  const fakes = testSurface(deps);
  if (fakes) {
    v1.use("/_test/*", testRoutesKeyGate(deps));
    v1.use("/_debug/*", testRoutesKeyGate(deps));
    v1.route("/", testRoutes(fakes, deps));
  }

  app.route("/v1", v1);
  return app;
}
