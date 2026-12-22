import { serve } from "@hono/node-server";
import { loadAdminEnv } from "@settle/config";
import { composeAdmin } from "./compose.js";

// admin-api: `node dist/admin/main.js` in the api image (deploy/compose.yml, service admin-api).
const env = loadAdminEnv();
const { app, close } = await composeAdmin(env);
const server = serve({ fetch: app.fetch, port: env.adminApiPort }, (info) => {
  console.log(`settle admin-api listening on :${info.port}`);
});

const shutdown = (): void => {
  server.close(() => {
    void close().finally(() => process.exit(0));
  });
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
