import { migrate } from "./migrate.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required (owner connection)");
  process.exit(1);
}
// The default is for local development and tests only; set DATABASE_APP_PASSWORD elsewhere.
const applied = await migrate(url, { appPassword: process.env.DATABASE_APP_PASSWORD ?? "settle_app" });
console.log(applied.length ? `applied: ${applied.join(", ")}` : "up to date");
