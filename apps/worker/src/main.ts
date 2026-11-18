import { loadEnv } from "@settle/config";
import { composeWorker } from "./compose.js";
import { startHealthServer } from "./health.js";
import { createWorker } from "./worker.js";

const env = loadEnv();
const { deps, close } = await composeWorker(env);
const worker = createWorker(deps);
const healthServer = await startHealthServer(worker.health, env.workerHealthPort);
deps.log.info("worker.started", { healthPort: env.workerHealthPort });

let shuttingDown = false;
const shutdown = (): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  // Stop claiming, let the in-flight message finish (bounded by its timeout), then close the database.
  healthServer.close();
  void worker
    .stop()
    .finally(() => close())
    .finally(() => process.exit(0));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
