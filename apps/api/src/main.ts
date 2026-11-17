import { serve } from "@hono/node-server";
import { loadEnv } from "@settle/config";
import { compose } from "./compose.js";

const env = loadEnv();
const { app, close } = await compose(env);
const server = serve({ fetch: app.fetch, port: env.apiPort }, (info) => {
  console.log(`settle api listening on :${info.port} (providers=${env.providers})`);
});

const shutdown = (): void => {
  server.close(() => {
    void close().finally(() => process.exit(0));
  });
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
