import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { installCrashGuards, printable, runMigrator } from "./migrateCli.js";
import { ADMIN_LOGIN_PASSWORD, APP_LOGIN, APP_PASSWORD, urlFor } from "./test/config.js";
import { useTestDb } from "./test/harness.js";

const t = useTestDb();
// The login role is cluster-wide and shared with parallel test packages: never rotate it here.
const opts = { rotatePassword: false };
const env = () => ({ DATABASE_URL: t.ownerUrl, SETTLE_ENV: "ci", DATABASE_APP_PASSWORD: APP_PASSWORD, DATABASE_ADMIN_PASSWORD: ADMIN_LOGIN_PASSWORD });
const fakeSchema = async (): Promise<boolean> =>
  Boolean((await t.owner<{ n: string | null }[]>`select to_regnamespace('fake')::text as n`)[0]?.n);

describe("runMigrator (the migrate one-off)", () => {
  it("without --with-fakes it never creates the fake schema", async () => {
    await t.owner`drop schema if exists fake cascade`;
    expect(await runMigrator([], env(), opts)).toMatch(/up to date|applied/);
    expect(await fakeSchema()).toBe(false);
  });

  it("--with-fakes creates the fake schema, usable by the app role, and is idempotent", async () => {
    await t.owner`drop schema if exists fake cascade`;
    await runMigrator(["--with-fakes"], env(), opts);
    await runMigrator(["--", "--with-fakes"], env(), opts);
    expect(await fakeSchema()).toBe(true);
    const name = new URL(t.ownerUrl).pathname.slice(1);
    const app = postgres(urlFor(name, { name: APP_LOGIN, password: APP_PASSWORD }), { max: 1, onnotice: () => {} });
    try {
      await app`insert into fake.kv (ns, key, value) values ('t', 'k', '1'::jsonb) on conflict do nothing`;
      expect((await app`select count(*)::int as n from fake.kv where ns = 't'`)[0]?.["n"]).toBe(1);
    } finally {
      await app.end();
    }
  });

  it("--with-fakes is refused on production and with SETTLE_ENV unset, before anything is applied", async () => {
    // An unreachable database: a refusal that came after migrate() started would be a connection error.
    const nowhere = "postgres://owner:owner@127.0.0.1:1/nowhere";
    const prod = { DATABASE_URL: nowhere, SETTLE_ENV: "production", DATABASE_APP_PASSWORD: "x".repeat(32), DATABASE_ADMIN_PASSWORD: "z".repeat(32) };
    await expect(runMigrator(["--with-fakes"], prod, opts)).rejects.toThrow(/--with-fakes is refused when SETTLE_ENV=production/);
    await expect(runMigrator(["--", "--with-fakes"], { DATABASE_URL: nowhere }, opts)).rejects.toThrow(/--with-fakes needs SETTLE_ENV/);
    // And against a real database, nothing fake appears.
    await t.owner`drop schema if exists fake cascade`;
    await expect(runMigrator(["--with-fakes"], { ...prod, DATABASE_URL: t.ownerUrl }, opts)).rejects.toThrow(/production/);
    expect(await fakeSchema()).toBe(false);
  });

  it("--no-fakes (staging's MIGRATE_ARGS once it runs PROVIDERS=real) migrates without the fake schema, and contradicts --with-fakes", async () => {
    await t.owner`drop schema if exists fake cascade`;
    expect(await runMigrator(["--no-fakes"], env(), opts)).toMatch(/up to date|applied/);
    expect(await fakeSchema()).toBe(false);
    await expect(runMigrator(["--no-fakes", "--with-fakes"], env(), opts)).rejects.toThrow(/--no-fakes.*--with-fakes|--with-fakes.*--no-fakes/);
  });

  it("needs DATABASE_ADMIN_PASSWORD on production, before anything is applied", async () => {
    const nowhere = "postgres://owner:owner@127.0.0.1:1/nowhere";
    await expect(runMigrator([], { DATABASE_URL: nowhere, SETTLE_ENV: "production", DATABASE_APP_PASSWORD: "x".repeat(32) }, opts)).rejects.toThrow(/DATABASE_ADMIN_PASSWORD is required/);
  });

  it("needs DATABASE_URL and refuses unknown flags", async () => {
    await expect(runMigrator([], { SETTLE_ENV: "ci" }, opts)).rejects.toThrow(/DATABASE_URL/);
    await expect(runMigrator(["--with-fake"], env(), opts)).rejects.toThrow(/--with-fake/);
  });
});

describe("what the migrate one-off prints", () => {
  it("cuts values and contacts from an error's message", () => {
    expect(printable(new Error("duplicate key for ada@okafor.studio\n  params: Adaeze"))).toBe("duplicate key for a***@okafor.studio\n  params: [redacted]");
    expect(printable("acct 0123456789")).toBe("acct ******6789");
  });

  it("prints an uncaught error or rejection that way too, and exits 1", () => {
    const listeners = new Map<string, (e: unknown) => void>();
    const printed: string[] = [];
    const exits: number[] = [];
    installCrashGuards({ on: (event, listener) => listeners.set(event, listener) }, (l) => printed.push(l), (c) => exits.push(c));
    expect([...listeners.keys()].sort()).toEqual(["uncaughtException", "unhandledRejection"]);
    for (const listener of listeners.values()) listener(new Error("failed for ada@okafor.studio"));
    expect(printed).toEqual(["failed for a***@okafor.studio", "failed for a***@okafor.studio"]);
    expect(exits).toEqual([1, 1]);
  });
});
