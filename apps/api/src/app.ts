import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { handleError, handleNotFound } from "./middleware/errors.js";
import { API_BODY_LIMIT, HOOK_BODY_LIMIT, limitBody, rawBody } from "./middleware/rawBody.js";
import { activityRoutes } from "./routes/activity.js";
import { authRoutes } from "./routes/auth.js";
import { bankRoutes } from "./routes/banks.js";
import { hookRoutes } from "./routes/hooks.js";
import { linkRoutes } from "./routes/links.js";
import { meRoutes } from "./routes/me.js";
import { publicRoutes } from "./routes/public.js";
import { receiptRoutes } from "./routes/receipts.js";
import { signupRoutes } from "./routes/signup.js";
import { testRoutes } from "./routes/testing.js";
import type { AppDeps, AppEnv, Fakes } from "./types.js";

const defaultLog = (message: string, err: unknown): void => {
  console.error(message, err);
};

/** The fakes' HTTP surface needs fake providers, SETTLE_ENV other than production and ENABLE_TEST_ROUTES. Anything else: absent (404). */
export function testSurface(deps: AppDeps): Fakes | undefined {
  const { providers, settleEnv, enableTestRoutes } = deps.env;
  return deps.fakes && providers === "fake" && settleEnv !== "production" && enableTestRoutes ? deps.fakes : undefined;
}

const sha = (s: string): Buffer => createHash("sha256").update(s).digest();

/** On staging the test routes also need `x-test-routes-key: TEST_ROUTES_KEY`; a missing or wrong key is a 404. */
function testRoutesKeyGate(deps: AppDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const { settleEnv, testRoutesKey } = deps.env;
    if (settleEnv === "staging") {
      const sent = c.req.header("x-test-routes-key");
      if (!testRoutesKey || !sent || !timingSafeEqual(sha(sent), sha(testRoutesKey))) return handleNotFound(c);
    }
    await next();
  };
}

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.onError(handleError((m, e) => (deps.log ?? defaultLog)(m, e)));
  app.notFound(handleNotFound);

  const v1 = new Hono<AppEnv>();
  const isHook = (path: string): boolean => path.startsWith("/v1/hooks/");

  // Webhooks: exact bytes, 256 KB. Everything else: small JSON, the web origin only, never cached.
  v1.use("/hooks/*", limitBody(HOOK_BODY_LIMIT), rawBody);
  const apiLimit = limitBody(API_BODY_LIMIT);
  const apiCors = cors({
    origin: deps.env.webOrigin,
    credentials: true,
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["content-type", "authorization", "x-settle-ticket"],
    maxAge: 600,
  });
  v1.use("*", (c, next) => (isHook(c.req.path) ? next() : apiCors(c, next)));
  v1.use("*", (c, next) => (isHook(c.req.path) ? next() : apiLimit(c, next)));
  // x-forwarded-for is ignored without TRUST_PROXY; say so once, since it usually means a misconfigured proxy.
  let warnedForwarded = false;
  v1.use("*", async (c, next) => {
    if (!deps.env.trustProxy && !warnedForwarded && c.req.header("x-forwarded-for") !== undefined) {
      warnedForwarded = true;
      (deps.log ?? defaultLog)("x-forwarded-for received but TRUST_PROXY is false: the header is ignored and the socket address is used", undefined);
    }
    await next();
  });
  v1.use("*", async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
  });

  v1.route("/", authRoutes(deps));
  v1.route("/", signupRoutes(deps));
  v1.route("/", bankRoutes(deps));
  v1.route("/", meRoutes(deps));
  v1.route("/", activityRoutes(deps));
  v1.route("/", linkRoutes(deps));
  v1.route("/", receiptRoutes(deps));
  v1.route("/", hookRoutes(deps));

  v1.route("/", publicRoutes(deps));
  const fakes = testSurface(deps);
  if (fakes) {
    v1.use("/_test/*", testRoutesKeyGate(deps));
    v1.route("/", testRoutes(fakes));
  }

  app.route("/v1", v1);
  return app;
}
