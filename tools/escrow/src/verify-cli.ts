import { promptHidden } from "./io.js";
import { runVerify } from "./verify.js";

// `pnpm escrow:verify --account <providerAccountId> --key <escrow-private.pem>` (docs/runbooks/escrow-exit.md).
process.exitCode = await runVerify(process.argv.slice(2), {
  readPassphrase: promptHidden,
  out: (l) => process.stdout.write(`${l}\n`),
  err: (l) => process.stderr.write(`${l}\n`),
  env: { DATABASE_ESCROW_URL: process.env.DATABASE_ESCROW_URL },
});
