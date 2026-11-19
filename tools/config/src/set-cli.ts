import { runSet } from "./cli.js";

// `pnpm config:set <kind> <file.json> --actor <name> --reason <text> [--effective-from <ISO>]`
process.exitCode = await runSet(process.argv.slice(2), {
  out: (l) => process.stdout.write(`${l}\n`),
  err: (l) => process.stderr.write(`${l}\n`),
  env: { DATABASE_URL: process.env.DATABASE_URL },
  now: () => new Date(),
  cwd: process.env.INIT_CWD ?? process.cwd(),
});
