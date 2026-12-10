import { userInfo } from "node:os";
import { main, runIdRelease } from "./cli.js";

// `pnpm ops:id:release <username> [--kind bvn|nin] --note <text> --yes`: with no --kind, every Tier 2 ID the user holds
process.exitCode = await main(runIdRelease, process.argv.slice(2), {
  out: (l) => process.stdout.write(`${l}\n`),
  err: (l) => process.stderr.write(`${l}\n`),
  env: { DATABASE_URL: process.env.DATABASE_URL, SETTLE_ENV: process.env.SETTLE_ENV, PII_KEYS: process.env.PII_KEYS, PII_KEY_CURRENT: process.env.PII_KEY_CURRENT },
  now: () => new Date(),
  user: userInfo().username,
});
