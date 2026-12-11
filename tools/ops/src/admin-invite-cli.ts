import { userInfo } from "node:os";
import { main, runAdminInvite } from "./cli.js";

// `pnpm ops:admin:invite <email> --name <name> --role <role> --note <text> --yes`: prints the join link on stdout only.
process.exitCode = await main(runAdminInvite, process.argv.slice(2), {
  out: (l) => process.stdout.write(`${l}\n`),
  err: (l) => process.stderr.write(`${l}\n`),
  env: { DATABASE_URL: process.env.DATABASE_URL, ADMIN_ORIGIN: process.env.ADMIN_ORIGIN },
  now: () => new Date(),
  user: userInfo().username,
});
