import { defineConfig, devices } from "@playwright/test";
import { createECDH } from "node:crypto";
import { ADMIN_INVITES_FILE } from "./e2e/admin/invites";
import { localTlsOnly } from "./e2e/smokeGuard";

const E2E_DB = "settle_e2e";
const BASE = "postgres://settle:settle@localhost:54329";
/**
 * One server, three addresses, as deployed: the app, the public site and the console. The first two must not be localhost
 * or 127.0.0.1: Next takes both for its own address and turns a redirect to the other one into a loop.
 */
const WEB = "http://app.localhost:3000";
const SITE = "http://site.localhost:3000";
const ADMIN = "http://localhost:3000";
/** The api's port. Set E2E_API_PORT when something else on this machine already has 4000. */
const API_PORT = process.env["E2E_API_PORT"] ?? "4000";
const API = `http://localhost:${API_PORT}`;
/**
 * The specs that flip a feature flag every test shares (the `_test/config/flags` overlay), or change fees, limits and
 * kill switches from the console (admin/settings): the "flags" project.
 */
const FLAG_SPECS = /(withdraw|flags|admin\/settings)\.spec\.ts/;
/** Against a stack that is already running (Caddy, the images): no servers are started. */
const EXTERNAL = process.env["E2E_BASE_URL"];

/** Browser push keys, made fresh for each run. The worker records pushes with its fake sender, so nothing is sent out. */
function pushKeys(): Record<string, string> {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const privateKey = Buffer.alloc(32);
  ecdh.getPrivateKey().copy(privateKey, 32 - ecdh.getPrivateKey().length);
  return { WEB_PUSH_PUBLIC_KEY: ecdh.getPublicKey("base64url"), WEB_PUSH_PRIVATE_KEY: privateKey.toString("base64url"), WEB_PUSH_SUBJECT: "mailto:e2e@example.com" };
}

/** The environment of the api and the worker. Fakes only; test routes on. No owner connection. */
const serverEnv: Record<string, string> = {
  NODE_ENV: "development",
  SETTLE_ENV: "local",
  EMAIL_PROVIDER: "fake",
  SMS_PROVIDER: "fake",
  PROVIDERS: "fake",
  ENABLE_TEST_ROUTES: "true",
  DATABASE_APP_URL: `postgres://settle_app_login:settle_app@localhost:54329/${E2E_DB}`,
  CODE_PEPPER: "e2e-code-pepper-0123456789abcdefghij",
  // Account recovery is off without it (RECOVERY_OFF); the worker derives the "It wasn't me" link's token from it.
  NOT_ME_TOKEN_SECRET: "e2e-not-me-token-secret-0123456789abcdef",
  CHAIN_HOOK_SECRET: "e2e-chain-hook-secret-0123456789",
  BASE_START_BLOCK: "1",
  // The Next rewrite passes x-forwarded-for through as the browser sent it, so each test sets its own.
  TRUST_PROXY: "true",
  WEB_ORIGIN: WEB,
  SITE_ORIGIN: SITE,
  API_PORT,
  API_ORIGIN: API,
  // The web's /api/admin/v1 rewrite (fixed at build time) and the console's origin and passkey relying party.
  ADMIN_API_ORIGIN: "http://localhost:4001",
  ADMIN_ORIGIN: ADMIN,
  ADMIN_RP_ID: "localhost",
  ...pushKeys(),
};

/** admin-api: the admin login only. It refuses to start with DATABASE_APP_URL set, so it gets its own environment. */
const adminEnv: Record<string, string> = {
  ...Object.fromEntries(Object.entries(serverEnv).filter(([k]) => k !== "DATABASE_APP_URL")),
  DATABASE_ADMIN_URL: `postgres://settle_admin_login:settle_admin@localhost:54329/${E2E_DB}`,
  ADMIN_API_PORT: "4001",
};

/** The setup step creates the database and runs the migrator (`--with-fakes`): it alone holds the owner URL. */
const setupEnv: Record<string, string> = {
  ...serverEnv,
  DATABASE_URL: `${BASE}/${E2E_DB}`,
  DATABASE_APP_PASSWORD: "settle_app",
  DATABASE_ADMIN_PASSWORD: "settle_admin",
  E2E_ADMIN_URL: `${BASE}/postgres`,
  E2E_DB_NAME: E2E_DB,
  // Where the setup writes the console invites the admin specs join with (e2e/admin/invites.ts).
  E2E_ADMIN_INVITES: ADMIN_INVITES_FILE,
};

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  fullyParallel: true,
  workers: 2,
  retries: 0,
  reporter: [["list"], ["html", { open: "never" }]],
  timeout: 30_000,
  expect: { timeout: 7_000 },
  use: {
    baseURL: EXTERNAL ?? WEB,
    // The local stack's Caddy uses its own internal CA; a real host's certificate must verify.
    ignoreHTTPSErrors: localTlsOnly(EXTERNAL),
    trace: "retain-on-failure",
    // Respect the system motion setting the way a user would: tests run with motion reduced.
    reducedMotion: "reduce",
  },
  projects: [
    { name: "chromium", testIgnore: [/smoke\.staging\.spec\.ts/, FLAG_SPECS], use: { ...devices["Desktop Chrome"] } },
    // The specs that switch a shared feature flag: after every other test, one at a time, so no other test ever runs
    // while a flag is flipped. (If a chromium test fails, Playwright skips this project: fix that first.)
    { name: "flags", testMatch: FLAG_SPECS, dependencies: ["chromium"], fullyParallel: false, workers: 1, use: { ...devices["Desktop Chrome"] } },
    // `pnpm e2e:smoke`: only against a running stack (E2E_BASE_URL), and the spec refuses any host but staging or localhost.
    ...(EXTERNAL ? [{ name: "staging-smoke", testMatch: /smoke\.staging\.spec\.ts/, use: { ...devices["Desktop Chrome"] } }] : []),
  ],
  // Started in order: database, api, admin-api, worker, web. Each waits for its own readiness signal.
  webServer: EXTERNAL ? [] : [
    {
      name: "setup",
      command: "node e2e/setup.mjs",
      env: setupEnv,
      wait: { stdout: /e2e\.setup\.ready/ },
      timeout: 60_000,
      reuseExistingServer: false,
    },
    {
      name: "api",
      command: "node ../api/dist/main.js",
      env: serverEnv,
      url: `${API}/v1/banks`,
      timeout: 60_000,
      reuseExistingServer: false,
    },
    {
      name: "admin-api",
      command: "node ../api/dist/admin/main.js",
      env: adminEnv,
      url: "http://localhost:4001/healthz",
      timeout: 60_000,
      reuseExistingServer: false,
    },
    {
      name: "worker",
      command: "node ../worker/dist/main.js",
      env: serverEnv,
      wait: { stdout: /worker\.started/ },
      timeout: 60_000,
      reuseExistingServer: false,
    },
    {
      // A production build, not `next dev`: dev compiles each route on its first request, which under
      // load outlasts the 7 s expect timeout and fails whichever test happens to visit a route first.
      // API_ORIGIN must be present at build time: the /api rewrite is fixed then.
      name: "web",
      command: "pnpm exec next build && pnpm exec next start --port 3000",
      env: { ...serverEnv, NODE_ENV: "production", NEXT_DIST_DIR: ".next-e2e", NEXT_TELEMETRY_DISABLED: "1" },
      url: ADMIN,
      timeout: 300_000,
      reuseExistingServer: false,
    },
  ],
});
