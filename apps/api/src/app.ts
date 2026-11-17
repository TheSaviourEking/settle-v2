import { Hono } from "hono";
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

/** The fakes' HTTP surface exists only with fake providers outside production. Everything else is absent (404). */
export function testSurface(deps: AppDeps): Fakes | undefined {
  return deps.fakes && deps.env.providers === "fake" && deps.env.nodeEnv !== "production" ? deps.fakes : undefined;
}

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.onError(handleError(deps.log ?? defaultLog));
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
    allowHeaders: ["content-type", "authorization", "x-settle-client"],
    maxAge: 600,
  });
  v1.use("*", (c, next) => (isHook(c.req.path) ? next() : apiCors(c, next)));
  v1.use("*", (c, next) => (isHook(c.req.path) ? next() : apiLimit(c, next)));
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

  const fakes = testSurface(deps);
  v1.route("/", publicRoutes(deps, { intentStatus: fakes !== undefined }));
  if (fakes) v1.route("/", testRoutes(fakes));

  app.route("/v1", v1);
  return app;
}
