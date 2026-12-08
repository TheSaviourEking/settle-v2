import { userInfo } from "node:os";
import { main, runCaseClose } from "./cli.js";

// `pnpm ops:case:close <caseId> --note <text>`
process.exitCode = await main(runCaseClose, process.argv.slice(2), {
  out: (l) => process.stdout.write(`${l}\n`),
  err: (l) => process.stderr.write(`${l}\n`),
  env: { DATABASE_URL: process.env.DATABASE_URL, SETTLE_ENV: process.env.SETTLE_ENV, PII_KEYS: process.env.PII_KEYS, PII_KEY_CURRENT: process.env.PII_KEY_CURRENT },
  now: () => new Date(),
  user: userInfo().username,
});
