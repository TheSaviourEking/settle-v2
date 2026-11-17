import { loadEnv } from "@settle/config";
import { composeWorker } from "./compose.js";
import { jsonLogger } from "./log.js";
import { createWorker } from "./worker.js";

const env = loadEnv();
const { deps, close } = await composeWorker(env);
const worker = createWorker(deps);
jsonLogger("worker.started", { outcome: env.providers });

let shuttingDown = false;
const shutdown = (): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  // Stop claiming, let the in-flight message finish (bounded by its timeout), then close the database.
  void worker
    .stop()
    .finally(() => close())
    .finally(() => process.exit(0));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
