import { appPasswordFrom } from "./appPassword.js";
import { migrate } from "./migrate.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required (owner connection)");
  process.exit(1);
}
let appPassword: string;
try {
  appPassword = appPasswordFrom(process.env);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
const applied = await migrate(url, { appPassword });
console.log(applied.length ? `applied: ${applied.join(", ")}` : "up to date");
