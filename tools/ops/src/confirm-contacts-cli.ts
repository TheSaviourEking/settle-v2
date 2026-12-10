import { userInfo } from "node:os";
import { main, runConfirmContacts } from "./cli.js";

// `pnpm ops:confirm-contacts <username> (--snapshot <changeId> | --current) --note <text> [--yes]`
process.exitCode = await main(runConfirmContacts, process.argv.slice(2), {
  out: (l) => process.stdout.write(`${l}\n`),
  err: (l) => process.stderr.write(`${l}\n`),
  env: { DATABASE_URL: process.env.DATABASE_URL, SETTLE_ENV: process.env.SETTLE_ENV, PII_KEYS: process.env.PII_KEYS, PII_KEY_CURRENT: process.env.PII_KEY_CURRENT },
  now: () => new Date(),
  user: userInfo().username,
});
