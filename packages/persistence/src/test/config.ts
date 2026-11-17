export const ADMIN_URL = process.env.TEST_DATABASE_URL ?? "postgres://settle:settle@localhost:54329/settle";
export const TEMPLATE_DB = "settle_test_template";

export function urlFor(database: string): string {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${database}`;
  return u.toString();
}
