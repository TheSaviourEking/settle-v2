import { runShow } from "./cli.js";

// `pnpm config:show`
process.exitCode = await runShow(process.argv.slice(2), {
  out: (l) => process.stdout.write(`${l}\n`),
  err: (l) => process.stderr.write(`${l}\n`),
  env: { DATABASE_URL: process.env.DATABASE_URL },
  now: () => new Date(),
  cwd: process.env.INIT_CWD ?? process.cwd(),
});
