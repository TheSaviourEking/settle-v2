import { runMigrator } from "./migrateCli.js";

try {
  console.log(await runMigrator(process.argv.slice(2), process.env));
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
