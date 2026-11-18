import { promptHidden } from "./io.js";
import { runKeygen } from "./keygen.js";

// `pnpm escrow:keygen --out <dir>`: on the offline machine only (docs/runbooks/escrow-exit.md).
process.exitCode = await runKeygen(process.argv.slice(2), {
  readPassphrase: promptHidden,
  out: (l) => process.stdout.write(`${l}\n`),
  err: (l) => process.stderr.write(`${l}\n`),
});
