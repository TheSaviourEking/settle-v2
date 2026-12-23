import { installCrashGuards, printable, runMigrator } from "./migrateCli.js";

installCrashGuards(process, (line) => console.error(line), (code) => process.exit(code));

try {
  console.log(printable(await runMigrator(process.argv.slice(2), process.env)));
} catch (e) {
  console.error(printable(e));
  process.exit(1);
}
